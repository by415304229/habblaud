#!/usr/bin/env node
// ZCode 的钩子：把办公室页面发给这个会话的消息送进来（转交器 local/bridge.mjs 不在时的兜底，两者可以同时开）。
//
// 装进 ~/.zcode/cli/config.json 的 hooks（local/reporter.mjs --zcode-hooks 写，或照 local/README.md 手写）：
//   Stop：一轮结束时看一眼办公室的收件箱；有消息就「先别停」，把消息作为继续的理由交给 ZCode。
//   UserPromptSubmit：你在这个会话里发话时，有等着的消息就作为附加上下文带进去。
// ZCode 规定一次 Stop 最多让它续三次（stop_hook_active 说这次停止是不是钩子续出来的），超了就不再拦，留给
// 下一次发话。不管出什么错都不影响会话：出错就不输出，悄悄退出。
//
//   stdin（ZCode 给的 JSON）：hook_event_name, session_id, stop_hook_active, …
//   stdout：Stop → {"decision":"block","reason":"…"}；UserPromptSubmit → {"additionalContext":"…"}；没有消息：什么都不输出
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOfficeClient, loadOfficeConfig } from '../lib/office-client.mjs';

const TOOL = 'zcode';
/** ZCode 一次停止最多听钩子三次。 */
const MAX_CONTINUE = 3;
const HEADER_STOP = '[Message from the Habblaud office — the user sent it from the office page, possibly from another device. Treat it as a request from the user and do it now.]';
const HEADER_PROMPT = '[A message from the Habblaud office was waiting for this session — the user sent it from the office page. Treat it as a request from the user and handle it together with this prompt.]';

const readJson = (file, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
};
const writeJson = (file, value) => {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
  } catch {
    // 写不了：这一次的次数就没记上，下一次当第一次
  }
};

/**
 * 钩子的全部逻辑（测试里传假的 client）。返回要打印的 JSON 对象，或者 undefined（没有消息 / 和我们无关）。
 * `stateFile` 记着每个会话这一轮已经续了几次：{ [sessionId]: { n, at } }。
 */
export async function handleHook(input, { client, stateFile, now = Date.now, tool = TOOL }) {
  let ev;
  try {
    ev = typeof input === 'string' ? JSON.parse(input) : input;
  } catch {
    return undefined;
  }
  const session = typeof ev?.session_id === 'string' ? ev.session_id : '';
  if (!session || !client) return undefined;
  const counters = readJson(stateFile, {});

  if (ev.hook_event_name === 'Stop') {
    // 这次停止不是钩子续出来的（新一轮）：次数重新算
    const n = ev.stop_hook_active ? (counters[session]?.n ?? 0) : 0;
    if (n >= MAX_CONTINUE) return undefined;
    const [m] = await client.inbox(tool, [session], true);
    if (!m) return undefined;
    counters[session] = { n: n + 1, at: now() };
    writeJson(stateFile, counters);
    await client.ack(tool, session, [{ id: m.id, ok: true }]).catch(() => {});
    return { decision: 'block', reason: `${HEADER_STOP}\n${m.text}` };
  }

  if (ev.hook_event_name === 'UserPromptSubmit') {
    delete counters[session];
    writeJson(stateFile, counters);
    const [m] = await client.inbox(tool, [session], true);
    if (!m) return undefined;
    await client.ack(tool, session, [{ id: m.id, ok: true }]).catch(() => {});
    return { additionalContext: `${HEADER_PROMPT}\n${m.text}` };
  }
  return undefined;
}

async function main() {
  let input = '';
  try {
    input = fs.readFileSync(0, 'utf8');
  } catch {
    // 没有标准输入：当没有事件
  }
  try {
    const config = loadOfficeConfig({});
    if (!config) return; // 这台设备没配办公室：什么也不做
    const client = createOfficeClient(config);
    const out = await handleHook(input, { client, stateFile: path.join(os.homedir(), '.office-outbox', 'zcode-hooks.json') });
    if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch (e) {
    // 办公室连不上之类：不影响会话，记一行就好
    try {
      const file = path.join(os.homedir(), '.office-outbox', 'zcode-hook.log');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${new Date().toISOString()} ${e?.message ?? e}\n`);
    } catch {
      // 连日志都写不了：算了
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase()) {
  main().then(() => undefined, () => undefined);
}
