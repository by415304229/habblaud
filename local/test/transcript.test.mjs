// 终端这条线的测试：ZCode / dsh 的对话 → Habblaud 终端能读的行 → 上报器分批传过去。
//   node --test local/test/transcript.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { assistantTextLine, clipResult, systemLine, toolResultLine, toolUseLine, userLine } from '../lib/transcript.mjs';
import { createDshAdapter, parseLog, textOf, transcriptLines } from '../adapters/dsh.mjs';
import { createZCodeAdapter } from '../adapters/zcode.mjs';
import { createReporter, parseArgs } from '../reporter.mjs';

/** 一行 → "类型:块"（user:string 是你说的原话，system:后面是级别）。 */
const kindOf = (line) => {
  const j = JSON.parse(line);
  if (j.type === 'system') return `system:${j.level}`;
  const c = j.message?.content;
  return `${j.type}:${Array.isArray(c) ? c[0].type : typeof c}`;
};
const kinds = (snap) => snap.transcript.map(kindOf);

// ---------------------------------------------------------------- 行的格式

test('lines look like a Claude Code transcript: one block per line, long content clipped', () => {
  const o = { uuid: 'm1', at: 1_800_000_000_000, cwd: 'C:/work/demo', messageId: 'msg1', model: 'glm-5.4' };
  const user = JSON.parse(userLine({ uuid: 'm0', at: o.at, cwd: o.cwd, text: '修一下登录页' }));
  assert.deepEqual(user, { type: 'user', uuid: 'm0', timestamp: '2027-01-15T08:00:00.000Z', cwd: o.cwd, message: { role: 'user', content: '修一下登录页' } });

  const text = JSON.parse(assistantTextLine({ ...o, text: 'x'.repeat(20_100) }));
  assert.equal(text.type, 'assistant');
  assert.deepEqual(Object.keys(text.message.content[0]), ['type', 'text']);
  assert.ok(text.message.content[0].text.length < 20_100);
  assert.match(text.message.content[0].text, /truncated 100 chars/);

  const use = JSON.parse(toolUseLine({ ...o, id: 'call_1', name: 'Edit', input: { file_path: 'a.ts', old_string: 'o'.repeat(5_000), new_string: 'n'.repeat(5_000) } }));
  assert.equal(use.message.content[0].id, 'call_1');
  assert.equal(use.message.content[0].input.file_path, 'a.ts');
  assert.ok(use.message.content[0].input.old_string.length < 4_100);

  const res = JSON.parse(toolResultLine({ uuid: 'm2', at: o.at, cwd: o.cwd, toolUseId: 'call_1', output: 'line\n'.repeat(500), isError: true }));
  const block = res.message.content[0];
  assert.equal(block.tool_use_id, 'call_1');
  assert.equal(block.is_error, true);
  assert.ok(block.content.split('\n').length <= 121);
  assert.equal(clipResult('y'.repeat(5_000)), `${'y'.repeat(4_000)}\n…[truncated 1000 chars]`);

  const sys = JSON.parse(systemLine({ uuid: 'm3', at: o.at, cwd: o.cwd, level: 'warn', text: 'Waiting for approval: Bash' }));
  assert.equal(sys.type, 'system');
  assert.equal(sys.subtype, 'informational');
  assert.equal(sys.level, 'warning'); // 解析器认的写法
  // 行里不能有真的换行（Habblaud 一行一条记录）
  for (const line of [userLine({ uuid: 'a', at: 1, cwd: 'c', text: 'a\nb' }), systemLine({ uuid: 'b', at: 1, cwd: 'c', text: 'a\r\nb' })]) assert.ok(!/[\r\n]/.test(line));
});

// ---------------------------------------------------------------- ZCode：一个临时库，走完整条线

const CLI_SCHEMA = `
  create table session_runtime_presence(session_id text primary key, process_id integer);
  create table session(id text primary key, title text, directory text, parent_id text);
  create table message(id text primary key, session_id text, sequence integer, time_created integer, time_updated integer, data text);
  create table part(id text primary key, session_id text, message_id text, time_created integer, time_updated integer, data text);`;
const INDEX_SCHEMA = `
  create table tasks(task_id text primary key, title text, model text, project_id text, root_path text, deleted integer default 0);
  create table projects(project_id text primary key, name text, deleted integer default 0);`;

/** 一个假的 ZCode 家目录：两个库 + 写入的小工具。 */
function zcodeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zcode-home-'));
  const cliDir = path.join(home, '.zcode', 'cli', 'db');
  fs.mkdirSync(cliDir, { recursive: true });
  fs.mkdirSync(path.join(home, '.zcode', 'v2'), { recursive: true });
  const cli = new DatabaseSync(path.join(cliDir, 'db.sqlite'));
  const idx = new DatabaseSync(path.join(home, '.zcode', 'v2', 'tasks-index.sqlite'));
  cli.exec(CLI_SCHEMA);
  idx.exec(INDEX_SCHEMA);
  idx.prepare("insert into projects values ('p1', 'Demo', 0)").run();
  idx.prepare("insert into tasks values ('sess_1', 'Fix login', 'zai/glm-5.4', 'p1', 'C:\\work\\demo', 0)").run();
  cli.prepare('insert into session values (?, ?, ?, null)').run('sess_1', 'Fix login', 'C:\\work\\demo');
  let clock = Date.now() - 10_000; // 真实的时间基准：适配器按「多久没动静」判断在不在线、命令跑了多久
  const message = (id, seq, data) =>
    cli.prepare('insert into message values (?, ?, ?, ?, ?, ?)').run(id, 'sess_1', seq, clock, clock, JSON.stringify({ time: { created: clock }, ...data }));
  const part = (id, messageId, data) => cli.prepare('insert into part values (?, ?, ?, ?, ?, ?)').run(id, 'sess_1', messageId, clock, clock, JSON.stringify(data));
  const setPart = (id, data) => cli.prepare('update part set data = ?, time_updated = ? where id = ?').run(JSON.stringify(data), clock, id);
  const finish = (id) => cli.prepare("update message set data = json_set(data, '$.time.completed', ?), time_updated = ? where id = ?").run(clock, clock, id);
  return {
    home,
    now: () => clock,
    advance: (ms) => (clock += ms),
    user: (id, seq, data = {}) => message(id, seq, { role: 'user', ...data }),
    assistant: (id, seq) => message(id, seq, { role: 'assistant', modelId: 'glm-5.4' }),
    text: (id, messageId, text) => part(id, messageId, { type: 'text', text }),
    reasoning: (id, messageId, text) => part(id, messageId, { type: 'reasoning', text }),
    call: (id, messageId, callID, tool, input, status, extra = {}) => part(id, messageId, { type: 'tool', tool, callID, state: { status, input, time: { start: clock }, ...extra } }),
    setPart,
    finish,
    seat: () => cli.prepare('insert or replace into session_runtime_presence values (?, ?)').run('sess_1', process.pid), // 进程号用测试自己的：反正活着
    leave: () => cli.prepare('delete from session_runtime_presence').run(),
    close: () => {
      cli.close();
      idx.close();
    },
  };
}

const cleanup = (t, z, adapter) =>
  t.after(() => {
    adapter.close();
    z.close();
    fs.rmSync(z.home, { recursive: true, force: true });
  });

test('ZCode: the conversation follows the session from backfill through tool results, approval and errors', (t) => {
  const z = zcodeHome();
  z.seat();
  // 已经发生的对话：一轮收尾的 + 一轮进行中的
  z.user('m1', 1);
  z.text('p1', 'm1', 'Fix the login page');
  z.assistant('m2', 2);
  z.reasoning('p2', 'm2', 'let me look at it');
  z.text('p3', 'm2', "I'll read the file first");
  z.call('p4', 'm2', 'call_1', 'Read', { file_path: 'C:\\work\\demo\\login.ts' }, 'completed', { output: 'export function login() {}' });
  z.finish('m2');
  z.user('m3', 3, { metadata: { visibility: 'model-only' } });
  z.text('p5', 'm3', '<system-reminder>hidden from the terminal</system-reminder>');
  z.assistant('m4', 4);
  z.text('p6', 'm4', 'Running the tests now');
  z.call('p7', 'm4', 'call_2', 'Bash', { command: 'npm test', description: 'Run the tests' }, 'running');

  const adapter = createZCodeAdapter({ home: z.home, now: z.now });
  cleanup(t, z, adapter);
  let s = adapter.poll()[0];
  assert.equal(s.state, 'working');
  // 刚上桌：补最近的对话；隐藏的消息不出现；还在跑的调用先写调用、结果等它结束
  assert.deepEqual(kinds(s), ['user:string', 'assistant:thinking', 'assistant:text', 'assistant:tool_use', 'user:tool_result', 'assistant:tool_use']);
  assert.equal(JSON.parse(s.transcript[0]).message.content, 'Fix the login page');
  assert.equal(JSON.parse(s.transcript[0]).cwd, 'C:/work/demo');
  assert.equal(JSON.parse(s.transcript[3]).message.content[0].input.file_path, 'C:\\work\\demo\\login.ts');
  assert.equal(JSON.parse(s.transcript[4]).message.content[0].tool_use_id, 'call_1');
  assert.equal(JSON.parse(s.transcript[5]).message.content[0].input.command, 'npm test');
  // 写到一半的那段话先不写：等它不再变化
  z.advance(1_000);
  assert.deepEqual(kinds(adapter.poll()[0]), []);
  z.advance(1_000);
  s = adapter.poll()[0];
  assert.deepEqual(kinds(s), ['assistant:text']);
  assert.equal(JSON.parse(s.transcript[0]).message.content[0].text, 'Running the tests now');

  // 调用结束 + 回合收尾
  z.setPart('p7', { type: 'tool', tool: 'Bash', callID: 'call_2', state: { status: 'completed', input: { command: 'npm test' }, output: '42 tests passed' } });
  z.finish('m4');
  z.advance(1_000);
  s = adapter.poll()[0];
  assert.equal(s.state, 'idle');
  assert.deepEqual(kinds(s), ['user:tool_result']);
  assert.equal(JSON.parse(s.transcript[0]).message.content[0].content, '42 tests passed');

  // 新任务：一个要你批准的命令
  z.user('m5', 5);
  z.text('p8', 'm5', 'also clean up the temp files');
  z.assistant('m6', 6);
  z.call('p9', 'm6', 'call_3', 'Bash', { command: 'rm -rf tmp', description: 'Clean up' }, 'pending');
  z.advance(1_000);
  s = adapter.poll()[0];
  assert.equal(s.state, 'waiting');
  assert.deepEqual(kinds(s), ['user:string']); // 等批准的调用还不出现在终端里
  assert.equal(JSON.parse(s.transcript[0]).message.content, 'also clean up the temp files');

  // 批准 → 开跑；同时模型说了一句话
  z.setPart('p9', { type: 'tool', tool: 'Bash', callID: 'call_3', state: { status: 'running', input: { command: 'rm -rf tmp' } } });
  z.text('p10', 'm6', 'Cleaning up, approved');
  z.advance(1_000);
  s = adapter.poll()[0];
  assert.equal(s.state, 'working');
  assert.deepEqual(
    s.activities.map((a) => a.toolName),
    ['Bash'],
  );
  assert.deepEqual(kinds(s), ['assistant:tool_use']); // 游标已经过去了，照样补上这次调用
  assert.equal(JSON.parse(s.transcript[0]).message.content[0].input.command, 'rm -rf tmp');

  // 这条命令报错收场：模型的那句话在结果前面
  z.setPart('p9', { type: 'tool', tool: 'Bash', callID: 'call_3', state: { status: 'error', input: { command: 'rm -rf tmp' }, output: 'rm: permission denied' } });
  z.finish('m6');
  z.advance(1_000);
  s = adapter.poll()[0];
  assert.equal(s.state, 'idle');
  assert.deepEqual(kinds(s), ['assistant:text', 'user:tool_result']);
  assert.equal(JSON.parse(s.transcript[0]).message.content[0].text, 'Cleaning up, approved');
  const failed = JSON.parse(s.transcript[1]).message.content[0];
  assert.equal(failed.is_error, true);
  assert.equal(failed.content, 'rm: permission denied');
  assert.ok(s.activities.some((a) => a.error));

  // 进程退出：会话离开
  z.leave();
  assert.deepEqual(adapter.poll(), []);
});

test('ZCode: with the terminal switched off nothing is read from the conversation', (t) => {
  const z = zcodeHome();
  z.seat();
  z.user('m1', 1);
  z.text('p1', 'm1', 'secret prompt');
  const adapter = createZCodeAdapter({ home: z.home, transcript: false });
  cleanup(t, z, adapter);
  const s = adapter.poll()[0];
  assert.equal(s.state, 'idle');
  assert.deepEqual(s.transcript, []);
});

// ---------------------------------------------------------------- dsh

test('dsh: only what you typed is a user line; tool errors come from message.isError', () => {
  const log = [
    { type: 'turn/start', seq: 5, time: 1000, data: { turn: 1 } },
    { type: 'user/message', seq: 9, time: 1100, data: { content: [{ type: 'text', text: 'add a login page' }], source: { kind: 'user' }, role: 'user', id: 'msg-9' } },
    { type: 'user/message', seq: 10, time: 1101, data: { content: [{ type: 'text', text: 'The time is 8:00' }], source: { kind: 'runtime-context' }, role: 'user', id: 'msg-10' } },
    {
      type: 'assistant/message',
      seq: 20,
      time: 1500,
      data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: 'plain page first' }, { type: 'text', text: 'Sure.' }, { type: 'tool-call', id: 'x' }], source: { kind: 'model', model: 'deepseek-flash' }, id: 'msg-20' } },
    },
    { type: 'tool/call', seq: 30, time: 1600, data: { callId: 'c1', name: 'pwsh', arguments: '{"command":"npm test","description":"Run the tests"}' } },
    { type: 'approval/asked', seq: 31, time: 1601, data: { id: 'ap1', toolName: 'pwsh', callId: 'c1', reason: 'may change things' } },
    { type: 'approval/decided', seq: 32, time: 1700, data: { id: 'ap1', outcome: 'allowed-once' } },
    { type: 'tool/result', seq: 33, time: 1800, data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: '1 failing' }], isError: true } } },
    { type: 'turn/end', seq: 34, time: 1900, data: { turn: 1, reason: { kind: 'error', message: 'tool failed' } } },
  ];
  const parsed = parseLog(Buffer.from(log.map((e) => JSON.stringify(e)).join('\n')));
  assert.deepEqual(
    parsed.calls.map((c) => [c.name, c.done, c.error, c.output]),
    [['pwsh', true, true, '1 failing']],
  );
  assert.deepEqual(
    parsed.events.map((e) => e.kind),
    ['user', 'assistant', 'call', 'approval', 'decided', 'result', 'turn-end'],
  );
  const lines = parsed.events.map((e) => transcriptLines(e, { cwd: 'C:/work/demo', id: 'session-1', model: 'deepseek-flash' })).flat().filter(Boolean);
  assert.deepEqual(
    lines.map(kindOf),
    ['user:string', 'assistant:thinking', 'assistant:text', 'assistant:tool_use', 'system:warning', 'system:info', 'user:tool_result', 'system:error'],
  );
  assert.equal(JSON.parse(lines[0]).message.content, 'add a login page');
  const use = JSON.parse(lines[3]).message.content[0];
  assert.equal(use.name, 'Bash'); // 认得的工具按 Claude Code 的名字显示
  assert.equal(use.input.command, 'npm test');
  assert.match(JSON.parse(lines[4]).content, /^Waiting for approval: pwsh: may change things$/);
  assert.equal(JSON.parse(lines[6]).message.content[0].is_error, true);
  assert.match(JSON.parse(lines[7]).content, /^Turn failed: tool failed$/);
  assert.equal(textOf([{ type: 'text', text: 'a' }, { type: 'image' }]), 'a');
  assert.equal(textOf([{ type: 'image' }]), undefined);
});

test('dsh adapter: the first look backfills recent talk, then only what is new', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const id = 'session-11111111-2222-3333-4444-555555555555';
  const pcFile = path.join(home, 'storages', 'session_projcache', 'sessions', `${id}.json`);
  const logFile = path.join(home, 'sessions', '--C-work-demo--', id, 'session.v4.jsonl.zstd');
  fs.mkdirSync(path.dirname(pcFile), { recursive: true });
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const cache = (open) =>
    fs.writeFileSync(
      pcFile,
      JSON.stringify({ record: { identity: { cwd: 'C:\\work\\demo' }, rows: { title: { val: 'Add login' }, turnBoundary: { val: { openTurnStartSeq: open ? 30 : null, lastTurn: 1 } } } } }),
    );
  const writeLog = (events) => fs.writeFileSync(logFile, zlib.zstdCompressSync(Buffer.from(events.map((e) => JSON.stringify(e)).join('\n'))));
  const say = (seq, time, text) => ({ type: 'user/message', seq, time, data: { content: [{ type: 'text', text }], source: { kind: 'user' }, role: 'user', id: `msg-${seq}` } });
  const reply = (seq, time, text) => ({ type: 'assistant/message', seq, time, data: { message: { role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model', model: 'deepseek-flash' }, id: `msg-${seq}` } } });
  const base = Date.now() - 10_000; // 日志里的事件都发生在十几秒前
  const first = [
    { type: 'session', version: 4, id, cwd: 'C:\\work\\demo' },
    { type: 'turn/start', seq: 5, time: base + 1_000, data: { turn: 1 } },
    say(9, base + 1_100, 'first task'),
    reply(20, base + 1_500, 'done with the first'),
    { type: 'turn/end', seq: 22, time: base + 1_600, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  const second = [
    { type: 'turn/start', seq: 30, time: base + 2_000, data: { turn: 2 } },
    say(31, base + 2_100, 'second task'),
    { type: 'tool/call', seq: 33, time: base + 2_200, data: { callId: 'c9', name: 'grep', arguments: '{"pattern":"login","path":"src"}' } },
    reply(40, base + 2_500, 'working on it'),
  ];
  let clock = Date.now() + 1_000;
  const adapter = createDshAdapter({ home, tool: 'dsh', toolLabel: 'DSH', now: () => clock });

  cache(false);
  writeLog(first);
  let s = adapter.poll()[0];
  assert.equal(s.state, 'idle');
  assert.deepEqual(
    s.transcript.map(kindOf),
    ['user:string', 'assistant:text'],
  ); // 刚上桌：补最近的一段对话
  assert.equal(JSON.parse(s.transcript[0]).message.content, 'first task');
  assert.equal(JSON.parse(s.transcript[1]).message.content[0].text, 'done with the first');
  assert.deepEqual(s.activities, []); // 状态那条线照旧：不重放历史

  clock += 1_000;
  cache(true);
  writeLog([...first, ...second]);
  s = adapter.poll()[0];
  assert.equal(s.state, 'working');
  assert.deepEqual(
    s.activities.map((a) => a.toolName),
    ['Grep'],
  );
  assert.deepEqual(
    s.transcript.map(kindOf),
    ['user:string', 'assistant:tool_use', 'assistant:text'],
  );
  assert.equal(JSON.parse(s.transcript[0]).message.content, 'second task');
  assert.equal(JSON.parse(s.transcript[1]).message.content[0].input.pattern, 'login');

  clock += 1_000;
  assert.deepEqual(adapter.poll()[0].transcript, []); // 同一份日志再读一遍：不重复
});

// ---------------------------------------------------------------- 上报器

const snap = (over = {}) => ({ key: 'zcode:s1', tool: 'zcode', toolLabel: 'ZCode', session: 's1', cwd: 'C:/work/demo', title: 'Fix login', model: 'GLM-5.4', state: 'idle', ...over });
const line = (i) => JSON.stringify({ type: 'user', uuid: `u${i}`, timestamp: '2027-01-15T08:00:00.000Z', message: { role: 'user', content: `line ${i}` } });
/** 适配器：每次 poll 把手里攒的对话行交出去。 */
const talkative = (get) => ({ name: 'fake', available: () => true, poll: () => [snap({ transcript: get.splice(0) })] });

/** 假的 Habblaud：记下收到的请求，按 "events:start" / "transcript:3" 的样子描述。没送到的（抛错）不算收到。 */
function hub(respond = () => ({ ok: true, status: 200 })) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const call = { path: url.split('/').pop(), body: JSON.parse(init.body), bytes: Buffer.byteLength(init.body) };
    const res = await respond(call);
    calls.push(call);
    return res;
  };
  return { calls, fetchImpl, brief: () => calls.map((c) => (c.path === 'events' ? `events:${c.body.event}` : `transcript:${c.body.lines.length}`)) };
}

test('reporter: events first (the session has to exist), then the conversation', async () => {
  const h = hub();
  const pending = [line(1), line(2)];
  const logs = [];
  const reporter = createReporter({ adapters: [talkative(pending)], port: 4747, fetchImpl: h.fetchImpl, log: (m) => logs.push(m) });
  await reporter.tick();
  assert.deepEqual(h.brief(), ['events:start', 'events:idle', 'transcript:2']);
  const post = h.calls[2].body;
  assert.deepEqual(Object.keys(post), ['tool', 'session', 'lines']);
  assert.equal(post.tool, 'zcode');
  assert.equal(post.session, 's1');
  assert.deepEqual(post.lines, [line(1), line(2)]);
  assert.deepEqual(logs, []); // 平时不出声

  await reporter.tick(); // 没有新的对话就不发
  assert.equal(h.calls.length, 3);
});

test('reporter: a long conversation goes out in batches that fit the request limit', async () => {
  const h = hub();
  // 每行 60 KB（中文一个字 3 字节）
  const pending = Array.from({ length: 10 }, (_, i) => JSON.stringify({ type: 'user', uuid: `u${i}`, message: { role: 'user', content: '中'.repeat(20_000) } }));
  await createReporter({ adapters: [talkative(pending)], port: 4747, fetchImpl: h.fetchImpl, log: () => {} }).tick();
  const batches = h.calls.filter((c) => c.path === 'transcript');
  assert.deepEqual(
    batches.map((b) => b.body.lines.length),
    [3, 3, 3, 1],
  );
  for (const b of batches) assert.ok(b.bytes < 200 * 1024, `${b.bytes} bytes`); // Habblaud 的上限是 256 KB
  assert.equal(batches.flatMap((b) => b.body.lines).length, 10);
});

test('reporter: when habblaud refuses a request it forgot the session — rebuild it, then send the conversation', async () => {
  let refuse = false;
  const h = hub(() => (refuse ? { ok: false, status: 400 } : { ok: true, status: 200 }));
  let clock = 0;
  const pending = [line(1)];
  const logs = [];
  const reporter = createReporter({ adapters: [talkative(pending)], port: 4747, now: () => clock, fetchImpl: h.fetchImpl, log: (m) => logs.push(m) });
  await reporter.tick();
  assert.deepEqual(h.brief(), ['events:start', 'events:idle', 'transcript:1']);
  assert.deepEqual(logs, []);

  // Habblaud 重启过而上报器没察觉：下一次心跳被拒
  h.calls.length = 0;
  refuse = true;
  clock = 130_000;
  await reporter.tick();
  assert.deepEqual(h.brief(), ['events:idle']); // 这一轮不再硬发对话
  assert.equal(logs.length, 1);
  assert.match(logs[0], /HTTP 400/);

  // 下一轮：小人重新建出来，对话补回
  h.calls.length = 0;
  refuse = false;
  clock = 131_000;
  await reporter.tick();
  assert.deepEqual(h.brief(), ['events:start', 'events:idle', 'transcript:1']);

  h.calls.length = 0;
  clock = 132_000;
  pending.push(line(2));
  await reporter.tick();
  assert.deepEqual(h.brief(), ['transcript:1']); // 已经补回的不重复
  assert.equal(JSON.parse(h.calls[0].body.lines[0]).uuid, 'u2');
});

test('reporter: after habblaud comes back, rebuilt characters get the tail of their conversation', async () => {
  let down = false;
  let clock = 0;
  const h = hub(() => {
    if (down) throw new Error('connection refused');
    return { ok: true, status: 200 };
  });
  const pending = [];
  const logs = [];
  const reporter = createReporter({ adapters: [talkative(pending)], port: 4747, now: () => clock, fetchImpl: h.fetchImpl, log: (m) => logs.push(m) });
  await reporter.tick();
  pending.push(...Array.from({ length: 5 }, (_, i) => line(i)));
  await reporter.tick();
  assert.deepEqual(h.brief(), ['events:start', 'events:idle', 'transcript:5']);

  h.calls.length = 0;
  down = true; // Habblaud 关了
  clock = 130_000;
  pending.push(line(5));
  await reporter.tick(); // 心跳发不出去；新的对话先攒着
  assert.deepEqual(h.brief(), []);

  down = false; // 开回来了
  clock = 135_000;
  await reporter.tick(); // 这一轮只重发心跳
  assert.deepEqual(h.brief(), ['events:idle']);
  assert.match(logs.at(-1), /rebuilding every character/);
  h.calls.length = 0;
  await reporter.tick(); // 重建小人 + 补回最近的对话（攒着的新行也在里面）
  assert.deepEqual(h.brief(), ['events:start', 'events:idle', 'transcript:6']);
});

test('reporter: a conversation nobody took is dropped once the session leaves; the switch turns it all off', async () => {
  let down = true;
  const h = hub(() => {
    if (down) throw new Error('connection refused');
    return { ok: true, status: 200 };
  });
  let snaps = [snap({ transcript: [line(1)] })];
  const adapter = { name: 'fake', available: () => true, poll: () => snaps };
  const reporter = createReporter({ adapters: [adapter], port: 4747, fetchImpl: h.fetchImpl, log: () => {} });
  await reporter.tick(); // Habblaud 没开：什么都发不出去
  down = false;
  snaps = []; // 会话走了
  await reporter.tick();
  assert.deepEqual(h.brief(), ['events:end']); // 它走了，没发完的对话也不用了
  h.calls.length = 0;
  await reporter.tick();
  assert.deepEqual(h.brief(), []);

  const off = hub();
  const loud = { name: 'fake', available: () => true, poll: () => [snap({ transcript: [line(1)] })] };
  await createReporter({ adapters: [loud], port: 4747, transcript: false, fetchImpl: off.fetchImpl, log: () => {} }).tick();
  assert.deepEqual(off.brief(), ['events:start', 'events:idle']);
  assert.equal(parseArgs(['--no-transcript']).transcript, false);
  assert.equal(parseArgs([], { REPORT_TRANSCRIPT: '0' }).transcript, false);
  assert.equal(parseArgs([], { REPORT_TRANSCRIPT: '1' }).transcript, true);
});

test('reporter: dry run prints the conversation instead of sending it', async () => {
  const logs = [];
  const adapter = { name: 'fake', available: () => true, poll: () => [snap({ transcript: [line(1), line(2)] })] };
  const fetchImpl = async () => {
    throw new Error('dry run must not send anything');
  };
  await createReporter({ adapters: [adapter], port: 4747, dryRun: true, fetchImpl, log: (m) => logs.push(m) }).tick();
  assert.deepEqual(
    logs.map((l) => l.replace('[reporter] ', '').replace(/\s+$/, '')),
    ['start     zcode:s1', 'idle      zcode:s1', 'transcript zcode:s1 +2 lines'],
  );
});
