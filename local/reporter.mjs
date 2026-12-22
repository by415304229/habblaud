#!/usr/bin/env node
// 上报器：每秒读一次本机 ZCode / dsh / Strata 的状态，把「变化」翻译成 Habblaud 的外部事件，
// 把新出现的对话传给 Habblaud 的终端（点开小人能看到它在干什么）。只读：不改任何 Agent 的文件和配置。
//
//   node local/reporter.mjs                 # 发给本机的 Habblaud（平时由 local/office.mjs 拉起）
//   node local/reporter.mjs --once          # 只读一轮，列出在线会话后退出（不发送）
//   node local/reporter.mjs --dry-run       # 只打印会发的事件和对话，不发送
//   选项：--port <端口>（默认 HABBLAUD_PORT 或 4747）  --verbose（每次发送都打印）  --interval <毫秒>
//         --no-transcript（不读也不传对话内容：点开小人看不到终端，只看得到状态）
//
// 多台设备汇到一间办公室：Habblaud 跑在服务器上，每台设备只跑这个上报器，把事件推过去。
//   node local/reporter.mjs --url https://office.example.com --token <密钥> [--device <设备名>]
//   也可以用环境变量 OFFICE_URL / OFFICE_TOKEN / OFFICE_DEVICE 配一次。给了 --url 就按远程模式发，
//   一间房 = 一台设备（会话原来的项目路径换成 C:/Devices/<设备名>；设备名默认用主机名）。
//
// 装到一台设备上（登录就启动，退了自动再起）——这是「每台设备都保证上报」靠的东西：
//   node local/reporter.mjs --install --url https://office.example.com --token <密钥> [--device <设备名>]
//   node local/reporter.mjs --status      # 装了没、在不在跑、往哪儿报、最近的日志
//   node local/reporter.mjs --uninstall
// 地址、密钥和设备名存在 ~/.office-reporter.env（每台设备一份；里面有密钥，别提交、别同步）。
// 优先级：命令行 > 环境变量 > 配置文件。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createDshAdapter } from './adapters/dsh.mjs';
import { createZCodeAdapter } from './adapters/zcode.mjs';
import { createDshRpc } from './lib/dsh-rpc.mjs';
import { diffEvents, heartbeatEvents } from './lib/diff.mjs';
import { readZCodePlanUsage } from './lib/plan-usage.mjs';
import { LOCK_PORTS, claimSingleInstance, lockFileFor, runningInstance } from './lib/single-instance.mjs';
import { installZCodeHooks, removeZCodeHooks, zcodeHooksState, ZCODE_CONFIG } from './lib/zcode-hooks.mjs';
import {
  LABEL,
  TASK_NAME,
  UNIT,
  autostartPaths,
  commandOf,
  launchdPlist,
  parseEnvFile,
  systemdUnit,
  upsertEnvFile,
  windowsPs1,
} from './lib/autostart.mjs';

/** Habblaud 规定会话 30 分钟没事件就离场；每 2 分钟补一次心跳，Habblaud 重启后小人也最多 2 分钟回来。 */
export const HEARTBEAT_MS = 2 * 60_000;
/** Habblaud 没开时，隔多久再试一次（一试通就全量重建）。 */
const RETRY_MS = 5_000;
const TIMEOUT_MS = 3_000;
const DEFAULT_PORT = 4747;
const WARN_EVERY_MS = 60_000;
/** 同一个会话被 Habblaud 拒绝后，隔多久才再当一次「它忘了这个会话」来重建。 */
const FORGET_COOLDOWN_MS = 10_000;
/** 远程模式下每台设备在办公室里的「楼层」前缀。 */
const DEVICE_ROOT = 'C:/Devices';
const LOCAL_URL = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\/?$/i;
/**
 * 多久去办公室报一次到（「这台设备还看着这些会话」，顺带取走给 dsh 的消息）。办公室那边 10 秒没报到就不让
 * 给这个会话发消息，所以要比它短。
 */
export const INBOX_MS = 4_000;
/** 多久把账户额度报一次给办公室（卡片上 30 分钟没更新就标成旧的）。 */
export const USAGE_MS = 5 * 60_000;
/**
 * 标题以这个开头的会话不报、也不替它收消息：办公室的转交器（local/bridge.mjs）自己就是一个 ZCode 会话，
 * 它只是条管道，不该作为小人出现在办公室里。
 */
export const BRIDGE_TITLE = '[office-bridge]';
/** 一批对话行：Habblaud 的请求体上限是 256 KB，按字节算（中文一个字 3 字节）。 */
const TRANSCRIPT_BYTES_PER_POST = 192 * 1024;
const TRANSCRIPT_LINES_PER_POST = 20;
/** 每个会话最多攒多少行没发出去（Habblaud 一直不开时丢最旧的）。 */
const TRANSCRIPT_BUFFER_MAX = 600;
/** Habblaud 重启后，给每个重建的小人补回最近多少行。 */
const TRANSCRIPT_TAIL = 120;
/** 日志文件超过这么多就轮换一次（留一份 .1）。 */
const LOG_ROTATE_BYTES = 5 * 1024 * 1024;

const USAGE = `Usage: node local/reporter.mjs [--once] [--dry-run] [--verbose] [--no-transcript] [--port <port>] [--interval <ms>]
                               [--url <https://office.example.com> --token <secret> [--device <name>]]
                               [--config <file>] [--log <file>]
                               [--install | --status | --uninstall | --zcode-hooks | --zcode-hooks-off]

  --install          把这台设备设成登录就上报（地址和密钥存进 ~/.office-reporter.env）
  --status           装了没、在不在跑、往哪儿报、最近的日志
  --uninstall        取消开机自启（配置文件留着）
  --local            只发给本机的 Habblaud，无视配置文件里的服务器（office.mjs 用它拉起本地办公室）
  --no-transcript    不读也不传对话内容（点开小人看不到终端，只看得到状态）
  --zcode-hooks      往 ZCode 的配置里加两个钩子（Stop / UserPromptSubmit：办公室发来的消息在一轮结束时、或你下次发话时送进会话）。
                     转交器（local/bridge.mjs）不在时的兜底；会先备份 ~/.zcode/cli/config.json
  --zcode-hooks-off  把那两个钩子拿掉
  环境变量：HABBLAUD_PORT  OFFICE_URL / OFFICE_TOKEN / OFFICE_DEVICE  REPORT_TRANSCRIPT=0  REPORT_PRESENCE_MIN`;

/** 设备名 → 能放进路径的样子（"MacBook Pro" → "MacBook-Pro"）。 */
export function deviceSlug(name) {
  return (
    String(name ?? '')
      .trim()
      .replace(/[\\/:*?"<>|\s]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'device'
  );
}

export function parseArgs(argv, env = process.env) {
  const out = { port: DEFAULT_PORT, dryRun: false, once: false, verbose: false, transcript: env.REPORT_TRANSCRIPT !== '0', interval: 1000, help: false };
  const configured = Number.parseInt(env.HABBLAUD_PORT ?? '', 10);
  if (Number.isInteger(configured) && configured > 0 && configured < 65536) out.port = configured;
  for (const k of ['url', 'token', 'device']) out[k] = env[`OFFICE_${k.toUpperCase()}`]?.trim() || undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--once') out.once = true;
    else if (a === '--verbose') out.verbose = true;
    else if (a === '--no-transcript') out.transcript = false;
    else if (a === '--install') out.install = true;
    else if (a === '--uninstall') out.uninstall = true;
    else if (a === '--status') out.status = true;
    else if (a === '--zcode-hooks') out.zcodeHooks = true; // 把办公室的钩子装进 ZCode 的配置（发消息的兜底）
    else if (a === '--zcode-hooks-off') out.zcodeHooksOff = true;
    else if (a === '--local') out.local = true; // 单机模式：无视配置文件里的服务器地址和密钥（office.mjs 用）
    else if (a === '-h' || a === '--help') out.help = true;
    else if (a === '--port' || a === '--interval') out[a.slice(2)] = Number(argv[++i]);
    else if (a === '--url' || a === '--token' || a === '--device' || a === '--config' || a === '--log') out[a.slice(2)] = argv[++i];
    else throw new Error(`unknown option: ${a}`);
  }
  return out;
}

/**
 * 本机有哪个 Agent 的数据就装哪个适配器（目录不存在的不装）。
 *
 * 能不能替一个工具收办公室里的消息，标在适配器上：
 *   inbox = 'direct'  上报器自己投递（本机的 dsh 有 RPC：deliver 把文字送进会话）
 *   inbox = 'remote'  上报器只报到，消息由别的进程来取（ZCode：转交器 local/bridge.mjs 或它的钩子）
 *   没有 inbox        这个工具收不了消息（Strata：没找到往会话里送东西的接口），办公室里输入框是关着的
 * planUsage() 有的话，读这个工具的账户额度（办公室顶部那张卡）。
 */
export function createAdapters({ home = os.homedir(), now = Date.now, env = process.env, transcript = true, dshRpc } = {}) {
  const presenceMin = Number.parseInt(env.REPORT_PRESENCE_MIN ?? '', 10) || 30;
  const zcode = createZCodeAdapter({ home, now, transcript });
  zcode.inbox = 'remote';
  zcode.planUsage = () => readZCodePlanUsage({ home, now });
  const dsh = createDshAdapter({ home: path.join(home, '.dsh'), tool: 'dsh', toolLabel: 'DSH', now, presenceMin, transcript });
  const rpc = dshRpc ?? createDshRpc({ home });
  dsh.inbox = 'direct';
  dsh.deliver = (session, text, id) => rpc.prompt(session, text, { requestId: id });
  const strata = createDshAdapter({ home: path.join(home, '.strata', 'data', 'agent', 'home'), tool: 'strata', toolLabel: 'Strata', now, presenceMin, transcript });
  return [zcode, dsh, strata];
}

export function createReporter({
  adapters,
  port,
  url,
  token,
  device,
  dryRun = false,
  verbose = false,
  transcript = true,
  now = Date.now,
  fetchImpl = fetch,
  log = console.log,
  heartbeatMs = HEARTBEAT_MS,
  inboxMs = INBOX_MS,
  usageMs = USAGE_MS,
}) {
  /** 发往哪里：没给 url 就是本机的 Habblaud；给了就是服务器上的（多台设备汇到一间办公室）。 */
  const root = url ? url.replace(/\/+$/, '') : `http://127.0.0.1:${port}`;
  const headers = { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) };
  /** 远程模式下一间房 = 一台设备：会话原来的项目路径换成 C:/Devices/<设备名>。 */
  const wire = device ? (ev) => ({ ...ev, cwd: `${DEVICE_ROOT}/${device}` }) : (ev) => ev;
  const timeoutMs = url ? 8_000 : TIMEOUT_MS;

  /** 每个适配器各记一份「Habblaud 那边知道的状态」：某个适配器某一轮读失败，不会让它的小人集体离场。 */
  const sent = adapters.map(() => new Map());
  /** 每个会话攒着的对话行：key → { tool, session, lines, sent }（sent 之前的已经交给 Habblaud）。 */
  const transcripts = new Map();
  const forgotAt = new Map();
  let forgotCount = 0;
  let hubDown = false;
  const lastWarn = new Map();
  /** 这一轮看到、还替它收消息的会话：{ tool, session, inbox, deliver }。 */
  let watching = [];
  let lastInboxAt = -Infinity;
  let lastUsageAt = -Infinity;
  /** 各工具上次报过去的额度（原文）：读数没变就不重复报。 */
  const usageSent = new Map();
  const say = (msg) => log(`[reporter] ${msg}`);
  const warn = (msg) => {
    if (now() - (lastWarn.get(msg) ?? -Infinity) < WARN_EVERY_MS) return;
    lastWarn.set(msg, now());
    say(msg);
  };
  let target = `port ${port}`;
  if (url) {
    try {
      target = new URL(`${root}/api/external/events`).host;
    } catch {
      throw new Error(`--url is not a valid URL: ${url}`);
    }
    if (!/^https:\/\//i.test(url) && !LOCAL_URL.test(url)) {
      say(`WARNING: ${target} is not HTTPS — the token and everything sent travel in clear text`);
    }
  }

  /** Habblaud 不认某个会话了（多半是它重启过）：下一轮用 start 把小人重新建出来，对话补回最近一段。 */
  function forget(key) {
    const t = now();
    if (t - (forgotAt.get(key) ?? -Infinity) < FORGET_COOLDOWN_MS) return;
    forgotAt.set(key, t);
    forgotCount++;
    for (const m of sent) m.delete(key);
    const buf = transcripts.get(key);
    if (buf) buf.sent = Math.max(0, buf.lines.length - TRANSCRIPT_TAIL);
  }

  function recover() {
    hubDown = false;
    for (const m of sent) m.clear(); // 下一轮把所有小人原样重建
    for (const b of transcripts.values()) b.sent = Math.max(0, b.lines.length - TRANSCRIPT_TAIL); // 重建后补回最近一段对话
    say('habblaud is back; rebuilding every character');
  }

  /** 发一个 JSON 过去。true = 收下了；false = 没送到或对方不收（原因已经打印过）。 */
  async function post(pathname, body, head, note = '') {
    if (dryRun) {
      say(`${head} ${note}`.trimEnd());
      return true;
    }
    try {
      const res = await fetchImpl(`${root}${pathname}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) {
        if (verbose) say(`${head} ${note}`.trimEnd());
        if (hubDown) recover();
        return true;
      }
      if (res.status === 400) forget(`${body.tool}:${body.session}`);
      if (res.status !== 404) warn(`habblaud refused ${pathname.endsWith('/transcript') ? 'a transcript batch' : 'an event'} (HTTP ${res.status}): ${head}`); // 404 = external agents turned off
      return false;
    } catch (e) {
      if (!hubDown) say(`habblaud at ${target} is not reachable — keeping watch; characters come back once it is up (${e.cause?.code ?? e.name})`);
      hubDown = true;
      return false;
    }
  }

  function queueTranscript(s) {
    let buf = transcripts.get(s.key);
    if (!buf) transcripts.set(s.key, (buf = { tool: s.tool, session: s.session, lines: [], sent: 0 }));
    buf.lines.push(...s.transcript);
    if (buf.lines.length > TRANSCRIPT_BUFFER_MAX) {
      const drop = buf.lines.length - TRANSCRIPT_BUFFER_MAX;
      buf.lines.splice(0, drop);
      buf.sent = Math.max(0, buf.sent - drop);
    }
  }

  /**
   * 发一个 JSON 过去并读回它的回答（收件箱和额度那几个接口）。没送到或对方不收：undefined（原因已经打印过，
   * 和 post 一样记下「Habblaud 没开」，通了一次就让小人重建）。
   */
  async function request(pathname, body) {
    if (dryRun) return undefined;
    try {
      const res = await fetchImpl(`${root}${pathname}`, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) {
        if (hubDown) recover();
        return await res.json();
      }
      if (res.status !== 404) warn(`habblaud refused ${pathname} (HTTP ${res.status})`); // 404 = 功能关着（外部 Agent 或消息）
      return undefined;
    } catch (e) {
      if (!hubDown) say(`habblaud at ${target} is not reachable — keeping watch; characters come back once it is up (${e.cause?.code ?? e.name})`);
      hubDown = true;
      return undefined;
    }
  }

  /**
   * 去办公室报个到（「这台设备还看着这些会话」：办公室据此决定能不能给它们发消息），并把给「本机直接投递」的
   * 工具（dsh）的消息送进会话、回报送达或失败。ZCode 的消息不在这里取：转交器和钩子自己去取。
   */
  async function pollInbox(t) {
    const groups = new Map();
    for (const w of watching) {
      if (!w.inbox) continue;
      if (!groups.has(w.tool)) groups.set(w.tool, { direct: w.inbox === 'direct', sessions: [], deliver: w.deliver });
      groups.get(w.tool).sessions.push(w.session);
    }
    for (const [tool, g] of groups) {
      const r = await request('/api/external/inbox', { tool, sessions: g.sessions, fetch: g.direct });
      for (const m of Array.isArray(r?.messages) ? r.messages : []) {
        if (typeof m?.id !== 'string' || typeof m?.session !== 'string' || typeof m?.text !== 'string') continue;
        const to = `${tool}:${String(m.session).slice(0, 32)}`;
        let result = { id: m.id, ok: true };
        try {
          if (!g.deliver) throw new Error('this device has no way to deliver to this session');
          await g.deliver(m.session, m.text, m.id);
          say(`message ${m.id} delivered to ${to}`);
        } catch (e) {
          result = { id: m.id, ok: false, error: String(e?.message ?? e).slice(0, 200) };
          say(`message ${m.id} not delivered to ${to} (${result.error})`);
        }
        await request('/api/external/inbox/ack', { tool, session: m.session, results: [result] });
      }
    }
    lastInboxAt = t;
  }

  /** 把各工具的账户额度报给办公室（顶部那张卡）：有读法的才报，读数和上次报的一样就不重复发。 */
  async function pushUsage(t) {
    for (const adapter of adapters) {
      if (typeof adapter.planUsage !== 'function') continue;
      let u;
      try {
        u = adapter.planUsage();
      } catch (e) {
        warn(`${adapter.name}: could not read its plan usage (${e.message})`);
        continue;
      }
      if (!u?.windows?.length) continue;
      const sig = JSON.stringify(u);
      if (usageSent.get(adapter.name) === sig) continue;
      const r = await request('/api/external/usage', { tool: adapter.name, windows: u.windows, fetchedAt: u.fetchedAt });
      if (r?.ok) usageSent.set(adapter.name, sig);
    }
    lastUsageAt = t;
  }

  /** 把攒着的对话发给 Habblaud 的终端。会话得先由事件建出来，所以排在事件之后；一批发不出去就停，下一轮接着来。 */
  async function flushTranscripts() {
    for (const buf of transcripts.values()) {
      while (buf.sent < buf.lines.length) {
        const chunk = [];
        let bytes = 2;
        for (let i = buf.sent; i < buf.lines.length && chunk.length < TRANSCRIPT_LINES_PER_POST; i++) {
          const need = Buffer.byteLength(JSON.stringify(buf.lines[i])) + 1;
          if (chunk.length && bytes + need > TRANSCRIPT_BYTES_PER_POST) break;
          chunk.push(buf.lines[i]);
          bytes += need;
        }
        const ok = await post('/api/external/transcript', { tool: buf.tool, session: buf.session, lines: chunk }, `transcript ${buf.tool}:${String(buf.session).slice(0, 32)} +${chunk.length} line${chunk.length > 1 ? 's' : ''}`);
        if (!ok) return;
        buf.sent += chunk.length;
      }
    }
  }

  /** 读一轮、翻译、发送，再去办公室报个到。返回这一轮发出的事件。 */
  async function tick() {
    const t = now();
    const wasDown = hubDown;
    const events = [];
    const alive = new Set();
    const seen = [];
    adapters.forEach((adapter, i) => {
      let snaps;
      try {
        // 转交器自己的那个 ZCode 会话不算：它只是条管道
        snaps = adapter.poll().filter((s) => !String(s.title ?? '').startsWith(BRIDGE_TITLE));
      } catch (e) {
        warn(`${adapter.name}: could not read this round (${e.message})`);
        return; // 这一轮当它没变化
      }
      for (const s of snaps) seen.push({ tool: s.tool, session: s.session, inbox: adapter.inbox, deliver: adapter.deliver });
      events.push(...diffEvents(sent[i], snaps, t));
      if (!transcript) return;
      for (const s of snaps) {
        alive.add(s.key);
        if (s.transcript?.length) queueTranscript(s);
      }
    });
    for (const key of transcripts.keys()) {
      if (!alive.has(key)) transcripts.delete(key); // 会话走了：没发完的对话也不用了
    }
    const every = hubDown ? RETRY_MS : heartbeatMs;
    for (const m of sent) events.push(...heartbeatEvents(m, t, every));
    const forgotBefore = forgotCount;
    for (const ev of events) await post('/api/external/events', wire(ev), `${ev.event.padEnd(9)} ${ev.tool}:${String(ev.session).slice(0, 32)}`, `${ev.toolName ?? ev.kind ?? ''} ${ev.text ?? ''}`);
    // 对话排在事件之后：会话得先在 Habblaud 那边建出来。刚连上、或有会话刚被拒绝的一轮只发事件，对话下一轮再补。
    if (transcript && !wasDown && forgotCount === forgotBefore) await flushTranscripts();
    // 报到和额度再往后：都得等会话在 Habblaud 那边建出来。刚连上的那一轮只发事件，下一次再报。
    watching = seen;
    if (!wasDown && !hubDown && forgotCount === forgotBefore) {
      if (t - lastInboxAt >= inboxMs) await pollInbox(t);
      if (!hubDown && t - lastUsageAt >= usageMs) await pushUsage(t);
    }
    return events;
  }

  return { tick };
}

function describe(snap) {
  const a = snap.activity;
  const what = snap.state === 'waiting' ? snap.waitingReason : a ? `${a.toolName ?? a.kind ?? ''} ${a.input?.file_path ?? a.input?.command ?? a.text ?? ''}` : '';
  const lines = snap.transcript?.length ? `  (+${snap.transcript.length} transcript lines)` : '';
  return `${snap.toolLabel.padEnd(7)} ${snap.state.padEnd(8)} ${String(snap.title).slice(0, 40).padEnd(40)} ${(what ?? '').slice(0, 50)}${lines}`;
}

// ---------------------------------------------------------------- 装到一台设备上

const HERE = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(HERE), '..');
const HOME = os.homedir();

/** 日志写成文件（自启动时没有终端可以打印）。超过 LOG_ROTATE_BYTES 就把旧的挪成 .1。 */
function fileLogger(file) {
  return (msg) => {
    try {
      try {
        if (fs.statSync(file).size > LOG_ROTATE_BYTES) fs.renameSync(file, `${file}.1`);
      } catch {
        // 还没有日志文件
      }
      fs.appendFileSync(file, `${new Date().toISOString()} ${msg}\n`);
    } catch {
      // 磁盘满了之类：没有别的地方可说
    }
  };
}

function run(cmd, argv) {
  const r = spawnSync(cmd, argv, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  return { code: r.status ?? (r.error ? 1 : 0), out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim(), error: r.error?.message };
}

/** Windows 上用系统自带的 Windows PowerShell 跑一段脚本（计划任务的命令只有它有）。 */
function powershell(script) {
  const file = path.join(os.tmpdir(), `office-reporter-${process.pid}-${Date.now()}.ps1`);
  fs.writeFileSync(file, script);
  try {
    return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file]);
  } finally {
    try {
      fs.unlinkSync(file);
    } catch {
      // 临时文件没删掉也不碍事
    }
  }
}

const fail = (msg) => {
  console.error(`[reporter] ${msg}`);
  process.exitCode = 1;
  return false;
};

/** 这台设备的自启动命令：node + 这个脚本 + 日志文件。密钥不在这里，在配置文件里。 */
function autostartCommand() {
  return commandOf({ node: process.execPath, script: HERE, cwd: REPO, log: autostartPaths({ home: HOME }).log });
}

/** ZCode 的钩子装到哪：它的配置文件、跑钩子用的 node、钩子脚本（都在这台设备上）。 */
function hookTarget() {
  return { configFile: ZCODE_CONFIG(HOME), node: process.execPath, script: path.join(REPO, 'local', 'hooks', 'zcode.mjs') };
}

function install(args, configFile) {
  if (!args.url || !args.token) {
    console.error(
      `[reporter] --install needs the office address and its token first:
    node local/reporter.mjs --install --url https://office.example.com --token <secret> [--device <name>]
  (they are saved to ${configFile}; later runs read them from there)`,
    );
    process.exitCode = 2;
    return;
  }
  // 地址和密钥存进配置文件：已经有的值不会被空值抹掉
  const old = fs.existsSync(configFile) ? fs.readFileSync(configFile, 'utf8') : '';
  fs.writeFileSync(configFile, upsertEnvFile(old, { OFFICE_URL: args.url, OFFICE_TOKEN: args.token, OFFICE_DEVICE: args.device }), { mode: 0o600 });
  if (process.platform !== 'win32') fs.chmodSync(configFile, 0o600);

  const cmd = autostartCommand();
  const paths = autostartPaths({ home: HOME });
  if (paths.kind === 'windows') {
    const r = powershell(windowsPs1(cmd, { kind: 'install' }));
    if (r.code !== 0 || r.error) return fail(`could not register the scheduled task "${TASK_NAME}": ${r.error ?? r.out}`);
    console.log(`[reporter] installed: scheduled task "${TASK_NAME}" starts the reporter at logon; a 2-minute check brings it back if it ever stops`);
  } else if (paths.kind === 'launchd') {
    fs.mkdirSync(path.dirname(paths.plist), { recursive: true });
    fs.writeFileSync(paths.plist, launchdPlist(cmd));
    const domain = `gui/${typeof process.getuid === 'function' ? process.getuid() : 0}`;
    run('launchctl', ['bootout', `${domain}/${LABEL}`]); // 装过就先卸下；没装过会报错，不用管
    const b = run('launchctl', ['bootstrap', domain, paths.plist]);
    if (b.code !== 0 || b.error) return fail(`launchctl could not load ${paths.plist}: ${b.error ?? b.out}`);
    run('launchctl', ['kickstart', '-k', `${domain}/${LABEL}`]);
    console.log(`[reporter] installed: ${paths.plist} (starts at login, launchd keeps it alive)`);
  } else {
    fs.mkdirSync(path.dirname(paths.unit), { recursive: true });
    fs.writeFileSync(paths.unit, systemdUnit(cmd));
    for (const step of [['daemon-reload'], ['enable', '--now', `${UNIT}.service`], ['restart', `${UNIT}.service`]]) {
      const r = run('systemctl', ['--user', ...step]);
      if (r.code !== 0 || r.error) return fail(`systemctl --user ${step.join(' ')} failed: ${r.error ?? r.out}\n  (no user session here? try: loginctl enable-linger "$USER", then log in again)`);
    }
    console.log(`[reporter] installed: ${paths.unit} (starts with your session, systemd restarts it)`);
  }
  console.log(`[reporter] config: ${configFile}`);
  console.log(`[reporter] log:    ${paths.log}`);
}

function uninstall() {
  const paths = autostartPaths({ home: HOME });
  if (paths.kind === 'windows') {
    const r = powershell(windowsPs1(autostartCommand(), { kind: 'uninstall' }));
    if (r.code !== 0 || r.error) return fail(`could not remove the scheduled task: ${r.error ?? r.out}`);
    console.log(`[reporter] removed scheduled task "${TASK_NAME}"`);
  } else if (paths.kind === 'launchd') {
    const domain = `gui/${typeof process.getuid === 'function' ? process.getuid() : 0}`;
    run('launchctl', ['bootout', `${domain}/${LABEL}`]);
    try {
      fs.rmSync(paths.plist);
    } catch {
      // 本来就没有
    }
    console.log(`[reporter] removed ${paths.plist}`);
  } else {
    run('systemctl', ['--user', 'disable', '--now', `${UNIT}.service`]);
    try {
      fs.rmSync(paths.unit);
    } catch {
      // 本来就没有
    }
    run('systemctl', ['--user', 'daemon-reload']);
    console.log(`[reporter] removed ${paths.unit}`);
  }
  console.log('[reporter] the config file stays (it holds the token); delete it by hand if you want it gone');
}

/** 装了没、在不在跑。返回 { installed, running, detail }。 */
function autostartState() {
  const paths = autostartPaths({ home: HOME });
  if (paths.kind === 'windows') {
    const r = powershell(windowsPs1(autostartCommand(), { kind: 'status' }));
    if (r.code !== 0 || r.error) return { installed: undefined, running: undefined, detail: r.error ?? r.out };
    try {
      const j = JSON.parse(r.out);
      // 任务计划程序的两种「结果」不是出错：267009 = 正在运行；2147946720 = 2 分钟检查时它已经在跑，没有重复启动
      const last = Number(j.lastResult);
      const outcome = last === 267009 ? 'started, still running' : last === 2147946720 ? 'the last 2-minute check found it running and left it alone' : `result ${j.lastResult}`;
      return { installed: j.installed, running: j.state === 'Running', detail: j.installed ? `state ${j.state}, last start ${j.lastRun}, ${outcome}` : '' };
    } catch {
      return { installed: undefined, running: undefined, detail: r.out };
    }
  }
  if (paths.kind === 'launchd') {
    const installed = fs.existsSync(paths.plist);
    const domain = `gui/${typeof process.getuid === 'function' ? process.getuid() : 0}`;
    const r = run('launchctl', ['print', `${domain}/${LABEL}`]);
    return { installed, running: r.code === 0, detail: r.out.split('\n')[0] };
  }
  const installed = fs.existsSync(paths.unit);
  const r = run('systemctl', ['--user', 'is-active', `${UNIT}.service`]);
  return { installed, running: r.out === 'active', detail: r.out };
}

function status(args, configFile) {
  const st = autostartState();
  console.log(`[reporter] autostart: ${st.installed ? 'installed' : 'not installed'}${st.running === undefined ? '' : st.running ? ', running' : ', not running'}${st.detail ? ` (${st.detail})` : ''}`);
  const running = runningInstance(lockFileFor(HOME, args.url ? LOCK_PORTS.remote : LOCK_PORTS.local));
  console.log(`[reporter] running reporter: ${running ? `pid ${running.pid} (since ${running.since})` : 'none found'}`);
  console.log(`[reporter] reports to: ${args.url ?? `(the local habblaud, port ${args.port})`}`);
  console.log(`[reporter] token: ${args.token ? `set (${args.token.length} chars)` : 'not set'}`);
  console.log(`[reporter] device: ${args.device ?? `${os.hostname()} (hostname)`}`);
  console.log(`[reporter] conversation in the terminal: ${args.transcript ? 'on' : 'off'}`);
  const hooks = zcodeHooksState(hookTarget());
  console.log(`[reporter] ZCode hooks (office messages at the end of a turn): ${hooks.enabled === undefined ? 'ZCode config not found or unreadable' : hooks.events.length === 2 ? `installed, ${hooks.enabled ? 'on' : 'OFF in ZCode (hooks.enabled is false)'}` : 'not installed (node local/reporter.mjs --zcode-hooks)'}`);
  console.log(`[reporter] config file: ${configFile}${fs.existsSync(configFile) ? '' : ' (none)'}`);
  const log = args.log ?? autostartPaths({ home: HOME }).log;
  try {
    const lines = fs.readFileSync(log, 'utf8').trimEnd().split('\n').slice(-8);
    console.log(`[reporter] last log lines (${log}):`);
    for (const l of lines) console.log(`  ${l}`);
  } catch {
    console.log('[reporter] no log yet');
  }
}

async function main() {
  const cli = process.argv.slice(2);
  // 配置：命令行 > 环境变量 > ~/.office-reporter.env（--config 换一个文件）
  const at = cli.indexOf('--config');
  const configFile = path.resolve(at >= 0 ? cli[at + 1] : path.join(HOME, '.office-reporter.env'));
  let fileConfig = {};
  try {
    fileConfig = parseEnvFile(fs.readFileSync(configFile, 'utf8'));
  } catch {
    // 还没有配置文件：按单机模式来
  }
  const args = parseArgs(cli, { ...fileConfig, ...process.env });
  if (args.help) {
    console.log(USAGE);
    return;
  }
  if (args.local) {
    // 本地办公室（office.mjs）拉起的那个上报器：只跟本机的 Habblaud 说话，哪怕这台设备配置过服务器
    args.url = args.token = args.device = undefined;
  }
  if (args.install) return install(args, configFile);
  if (args.uninstall) return uninstall();
  if (args.status) return status(args, configFile);
  if (args.zcodeHooks || args.zcodeHooksOff) {
    const target = hookTarget();
    const r = args.zcodeHooks ? installZCodeHooks(target) : removeZCodeHooks(target);
    if (r.changed && r.backup) console.log(`[reporter] ZCode config backed up to ${r.backup}`);
    const hooks = zcodeHooksState(target);
    console.log(`[reporter] ZCode hooks ${hooks.events.length ? `installed for ${hooks.events.join(', ')}${hooks.enabled ? '' : ' — but hooks.enabled is false in ZCode, so they will not run'}` : 'not installed'} (${target.configFile})`);
    if (args.zcodeHooks && hooks.enabled) console.log('[reporter] open ZCode sessions pick the hooks up when they start; sessions that were already open keep going without them');
    return;
  }

  const home = HOME;
  const adapters = createAdapters({ home, env: { ...fileConfig, ...process.env }, transcript: args.transcript }).filter((a) => a.available());
  if (!adapters.length) {
    console.error(`[reporter] no ZCode / dsh / Strata data found under ${home}`);
    process.exitCode = 2;
    return;
  }
  // 远程模式：每台设备在办公室里是一间房，设备名默认用主机名
  const remote = args.url ? { url: args.url, token: args.token, device: deviceSlug(args.device ?? os.hostname()) } : {};
  const room = remote.device ? `  (room: ${DEVICE_ROOT}/${remote.device})` : '';
  const log = args.log ? fileLogger(args.log) : console.log;
  if (args.once) {
    for (const adapter of adapters) {
      let snaps;
      try {
        snaps = adapter.poll();
      } catch (e) {
        console.log(`[reporter] ${adapter.name}: could not read (${e.message})`);
        continue;
      }
      console.log(`[reporter] ${adapter.name}: ${snaps.length} active session(s)`);
      for (const s of snaps) console.log(`  ${describe(s)}  →  ${s.cwd}${room}`);
    }
    return;
  }
  // 一台设备上只跑一个上报器：新实例让旧的退出再占上（Windows 上停计划任务不会结束 node 子进程，
  // 旧的会一直跑下去，手里可能还是过期的密钥）。--once / --dry-run 只是看一眼，不抢。
  if (!args.dryRun) {
    const lockPort = args.url ? LOCK_PORTS.remote : LOCK_PORTS.local;
    const lock = await claimSingleInstance({
      port: lockPort,
      lockFile: lockFileFor(HOME, lockPort),
      log: (m) => log(`[reporter] ${m}`),
    });
    if (lock.detail) log(`[reporter] ${lock.detail}`);
  }
  const where = args.url ? new URL(args.url).host : `port ${args.port}`;
  const as = remote.device ? ` as device "${remote.device}"` : '';
  const talk = args.transcript ? '' : ', terminal off';
  log(`[reporter] watching ${adapters.map((a) => a.name).join(', ')} → habblaud at ${where}${as}${args.dryRun ? ' (dry run)' : ''}${talk}`);
  // 自启动时没有终端，出了意料之外的错也不能悄悄死掉：记进日志，下一轮接着来
  if (args.log) {
    for (const event of ['uncaughtException', 'unhandledRejection']) {
      process.on(event, (e) => log(`[reporter] ${event}: ${e?.stack ?? e}`));
    }
  }
  const reporter = createReporter({ adapters, port: args.port, dryRun: args.dryRun, verbose: args.verbose, transcript: args.transcript, log, ...remote });
  await reporter.tick().catch((e) => log(`[reporter] first round failed (${e?.message ?? e})`));
  let busy = false;
  setInterval(() => {
    if (busy) return;
    busy = true;
    reporter
      .tick()
      .catch((e) => log(`[reporter] this round failed (${e?.message ?? e}); trying again next second`))
      .finally(() => {
        busy = false;
      });
  }, args.interval);
}

/** 被直接运行（而不是被测试 import）时才启动。Windows 上盘符大小写不敏感，比较时统一成小写。 */
function isMain() {
  try {
    return !!process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === HERE.toLowerCase();
  } catch {
    return false;
  }
}

if (isMain()) {
  main().catch((e) => {
    console.error(`[reporter] ${e?.stack ?? e}`);
    process.exitCode = 1;
  });
}
