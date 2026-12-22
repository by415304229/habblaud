#!/usr/bin/env node
// 办公室 → 本机 ZCode 会话 的转交器（ZCode 这一半）。
//
// 办公室页面发给某个 ZCode 会话的消息，得有人在本机把它送进那个会话。ZCode 没有给外部程序用的「往会话里送一句
// 话」的接口，但 ZCode 自己的 Agent 有一个（SendToSession）。所以转交器分两半：
//   这一半（脚本，不起模型）：挂在办公室的收件箱上，等到有一条给本机 ZCode 会话的消息就把它打印出来然后退出；
//   另一半（一个一直开着的 ZCode 会话，标题以 "[office-bridge]" 开头）：用后台任务跑这个脚本，脚本一退出它就被
//   唤醒，把消息原样用 SendToSession 送进目标会话，再用 --ack 回报送达，然后再把脚本跑起来。
//
//   node local/bridge.mjs                      # 等到一条消息：打印 {"id","session","text"} 后退出（最长等 6 小时，然后打印 {"idle":true}）
//   node local/bridge.mjs --next               # 再打印一次取到的那条（没有：{"none":true}）
//   node local/bridge.mjs --ack <id> ok --session <会话id>            # 送到了
//   node local/bridge.mjs --ack <id> error --session <会话id> --error "<原因>"
//
// 地址和密钥用上报器那一份（~/.office-reporter.env 或 OFFICE_URL / OFFICE_TOKEN）。只有登录了办公室页面的人才能发
// 消息，所以这里送到什么就转交什么，一个字不改。取消息是「一次一条、送到才算」：ZCode 的钩子（local/hooks）也
// 在取，但同一条消息不会有两边都拿到。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createZCodeAdapter } from './adapters/zcode.mjs';
import { createOfficeClient, loadOfficeConfig } from './lib/office-client.mjs';
import { BRIDGE_TITLE } from './reporter.mjs';

const HERE = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(HERE), '..');
const TOOL = 'zcode';
/** 多久问一次办公室（一条消息从点「发送」到转交，最多等这么久加一次模型往返）。 */
const POLL_MS = 2_500;
/** 等多久没有任何消息就退出一次（让转交会话重新起一轮，顺手确认它还活着）。 */
const MAX_WAIT_MS = 6 * 60 * 60_000;
/** 办公室连不上多久就退出报错（再等下去消息会在办公室那边过期）。 */
const GIVE_UP_MS = 30 * 60_000;

const USAGE = `Usage: node local/bridge.mjs                       wait for the next office message to a ZCode session on this device
       node local/bridge.mjs --next              print the message taken last ({"none":true} if there is none)
       node local/bridge.mjs --ack <id> ok --session <sessionId>
       node local/bridge.mjs --ack <id> error --session <sessionId> --error "<why>"
Options: --url <https://office.example.com> --token <secret> --config <file>   (default: ~/.office-reporter.env)`;

function parseArgs(argv) {
  const out = { maxWaitMs: MAX_WAIT_MS, pollMs: POLL_MS };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--next') out.next = true;
    else if (a === '--ack') out.ack = argv[++i];
    else if (a === 'ok') out.ok = true;
    else if (a === 'error') out.ok = false;
    else if (a === '--session' || a === '--error' || a === '--url' || a === '--token' || a === '--config' || a === '--log') out[a.slice(2)] = argv[++i];
    else if (a === '--max-wait') out.maxWaitMs = Number(argv[++i]);
    else if (a === '-h' || a === '--help') out.help = true;
    else throw new Error(`unknown option: ${a}`);
  }
  return out;
}

/** 转交器的几个文件都在这里（~/.office-outbox）。 */
export function outboxDir(home = os.homedir()) {
  return path.join(home, '.office-outbox');
}

export async function main(argv = process.argv.slice(2), { home = os.homedir(), fetchImpl = fetch, now = Date.now, log = console.error, out = console.log } = {}) {
  const args = parseArgs(argv);
  if (args.help) return console.log(USAGE);
  const dir = outboxDir(home);
  fs.mkdirSync(dir, { recursive: true });
  const configFile = args.config ?? path.join(home, '.office-reporter.env');
  const config = loadOfficeConfig({ home, configFile, env: { ...process.env, ...(args.url ? { OFFICE_URL: args.url } : {}), ...(args.token ? { OFFICE_TOKEN: args.token } : {}) } });
  if (!config) return log(`[bridge] the office address is not configured (OFFICE_URL, or ${configFile})`), 2;
  const client = createOfficeClient({ ...config, fetchImpl });
  const taken = path.join(dir, 'bridge-next.json');

  // ---- 回报送达（转交会话在 SendToSession 之后调用）
  if (args.ack) {
    if (!args.session) return log('[bridge] --ack needs --session <sessionId>'), 2;
    if (args.ok === undefined) return log('[bridge] --ack needs ok or error'), 2;
    try {
      await client.ack(TOOL, args.session, [{ id: args.ack, ok: args.ok, ...(args.ok ? {} : { error: String(args.error ?? 'SendToSession failed').slice(0, 200) }) }]);
      // 确认过了，取到的那条就不用再留着
      try {
        if (JSON.parse(fs.readFileSync(taken, 'utf8'))?.id === args.ack) fs.unlinkSync(taken);
      } catch {
        // 本来就没有
      }
      return out(JSON.stringify({ acked: args.ack, ok: args.ok }));
    } catch (e) {
      return log(`[bridge] could not confirm ${args.ack}: ${e.message}`), 1;
    }
  }

  // ---- 再读一次取到的那条
  if (args.next) {
    try {
      return out(fs.readFileSync(taken, 'utf8').trim());
    } catch {
      return out('{"none":true}');
    }
  }

  // ---- 等消息
  const adapter = createZCodeAdapter({ home, now, transcript: false });
  if (!adapter.available()) return log(`[bridge] no ZCode data under ${home}`), 2;
  const started = now();
  let downSince;
  let lastErr = '';
  const beat = () => {
    try {
      fs.writeFileSync(path.join(dir, 'bridge.json'), JSON.stringify({ pid: process.pid, at: Math.floor(now() / 1000) }));
    } catch {
      // 磁盘满了之类：下一次再写
    }
  };
  for (;;) {
    const sessions = adapter
      .poll()
      .filter((s) => !String(s.title ?? '').startsWith(BRIDGE_TITLE))
      .map((s) => s.session);
    try {
      const messages = sessions.length ? await client.inbox(TOOL, sessions, true) : [];
      if (messages.length) {
        // 几条一起来（几个会话各有一条）也只交第一条：其余的留在办公室的收件箱里，下一轮再取
        const m = messages[0];
        fs.writeFileSync(taken, JSON.stringify({ ...m, takenAt: now() }));
        return out(JSON.stringify({ id: m.id, session: m.session, text: m.text }));
      }
      downSince = undefined;
      beat();
    } catch (e) {
      downSince ??= now();
      if (e.message !== lastErr) log(`[bridge] ${e.message}`);
      lastErr = e.message;
      if (now() - downSince >= GIVE_UP_MS) return out(JSON.stringify({ error: e.message }));
    }
    if (now() - started >= args.maxWaitMs) return out(JSON.stringify({ idle: true }));
    await new Promise((r) => setTimeout(r, args.pollMs));
  }
}

/** 转交器活着吗：心跳文件 30 秒内更新过。{ alive, pid, age }. */
export function bridgeState(home = os.homedir(), now = Date.now()) {
  try {
    const b = JSON.parse(fs.readFileSync(path.join(outboxDir(home), 'bridge.json'), 'utf8'));
    const age = now() / 1000 - b.at;
    return { alive: age <= 30, pid: b.pid, age };
  } catch {
    return { alive: false };
  }
}

const isMain = (() => {
  try {
    return !!process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === HERE.toLowerCase();
  } catch {
    return false;
  }
})();

if (isMain) {
  main().then(
    (code) => {
      if (typeof code === 'number') process.exitCode = code;
    },
    (e) => {
      console.error(`[bridge] ${e?.stack ?? e}`);
      process.exitCode = 1;
    },
  );
}
