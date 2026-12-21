// 上报器的测试：node --test local/test/
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createDshAdapter, parseLog } from '../adapters/dsh.mjs';
import { roomPath } from '../adapters/zcode.mjs';
import { diffEvents, heartbeatEvents } from '../lib/diff.mjs';
import { createReporter, deviceSlug, parseArgs } from '../reporter.mjs';

const snap = (over = {}) => ({
  key: 'zcode:s1',
  tool: 'zcode',
  toolLabel: 'ZCode',
  session: 's1',
  cwd: 'C:/work/demo',
  title: 'Fix login',
  model: 'GLM-5.4',
  state: 'idle',
  ...over,
});
const names = (events) => events.map((e) => e.event);

test('a new session arrives with start plus its current state', () => {
  assert.deepEqual(names(diffEvents(new Map(), [snap()], 1)), ['start', 'idle']);
  assert.deepEqual(names(diffEvents(new Map(), [snap({ state: 'working' })], 1)), ['start', 'prompt']);
  const got = diffEvents(
    new Map(),
    [snap({ state: 'working', activity: { key: 'c1', toolName: 'Read', input: { file_path: 'a.ts' } } })],
    1,
  );
  assert.deepEqual(names(got), ['start', 'activity']);
  assert.equal(got[1].toolName, 'Read');
  const waiting = diffEvents(new Map(), [snap({ state: 'waiting', waitingReason: 'approve Bash: rm -rf' })], 1);
  assert.deepEqual(names(waiting), ['start', 'waiting']);
  assert.equal(waiting[1].text, 'approve Bash: rm -rf');
});

test('state changes become the matching events, in order', () => {
  const prev = new Map();
  diffEvents(prev, [snap()], 1);
  let got = diffEvents(prev, [snap({ state: 'working' })], 2);
  assert.deepEqual(names(got), ['prompt']); // 回合开始，还没调用工具

  const edit = { key: 'c1', toolName: 'Edit', input: { file_path: 'a.ts' } };
  got = diffEvents(prev, [snap({ state: 'working', activities: [edit], activity: edit })], 3);
  assert.deepEqual(names(got), ['activity']); // 新调用只报一次
  got = diffEvents(prev, [snap({ state: 'working', activity: edit })], 4);
  assert.deepEqual(names(got), []); // 没变化就不发

  got = diffEvents(prev, [snap({ state: 'waiting', waitingReason: 'approve Bash: npm test' })], 5);
  assert.deepEqual(names(got), ['waiting']);
  got = diffEvents(prev, [snap({ state: 'waiting', waitingReason: 'approve Bash: npm run build' })], 6);
  assert.deepEqual(names(got), ['waiting']); // 换了要批的命令 → 再说一次

  // 批准后接着干：不是新任务，也不该再举手
  got = diffEvents(prev, [snap({ state: 'working' })], 7);
  assert.deepEqual(names(got), ['activity']);
  assert.equal(got[0].kind, 'think');
  const next = { key: 'c2', toolName: 'Bash', input: { command: 'npm test' } };
  got = diffEvents(prev, [snap({ state: 'waiting', waitingReason: 'approve Bash: npm test' })], 8);
  assert.deepEqual(names(got), ['waiting']);
  got = diffEvents(prev, [snap({ state: 'working', activities: [next], activity: next })], 9);
  assert.deepEqual(names(got), ['activity']); // 批完就有新调用：只报调用

  got = diffEvents(prev, [snap({ state: 'idle' })], 10);
  assert.deepEqual(names(got), ['idle']);
  got = diffEvents(prev, [], 11);
  assert.deepEqual(names(got), ['end']);
  assert.equal(prev.size, 0);
});

test('a failed turn ends with a warning before idle', () => {
  const prev = new Map();
  diffEvents(prev, [snap({ state: 'working' })], 1);
  const got = diffEvents(prev, [snap({ state: 'idle', lastError: 'turn failed' })], 2);
  assert.deepEqual(names(got), ['activity', 'idle']);
  assert.equal(got[0].kind, 'error');
});

test('every event carries tool/cwd/title/model, so any one event can rebuild a character', () => {
  for (const e of diffEvents(new Map(), [snap({ state: 'working' })], 1)) {
    assert.equal(e.tool, 'zcode');
    assert.equal(e.cwd, 'C:/work/demo');
    assert.equal(e.title, 'Fix login');
    assert.equal(e.model, 'GLM-5.4');
  }
});

test('heartbeat only speaks for sessions that have been quiet, and keeps their state', () => {
  const prev = new Map();
  diffEvents(prev, [snap(), snap({ key: 'dsh:s2', tool: 'dsh', toolLabel: 'DSH', session: 's2', state: 'working' })], 0);
  assert.deepEqual(names(heartbeatEvents(prev, 60_000, 120_000)), []);
  const got = heartbeatEvents(prev, 130_000, 120_000);
  assert.deepEqual(names(got), ['idle', 'activity']);
  assert.equal(got[1].kind, 'think');
  assert.deepEqual(names(heartbeatEvents(prev, 140_000, 120_000)), []);
});

test('ZCode sessions sit in a room you can recognise', () => {
  const home = 'C:\\Users\\me';
  const room = (o) => roomPath({ home, ...o });
  assert.equal(room({ rootPath: 'C:\\Users\\me\\code\\Gymmax', projectName: 'Gymmax' }), 'C:/Users/me/code/Gymmax');
  assert.equal(room({ rootPath: 'C:\\Users\\me\\code\\D4keyHelp-main', projectName: 'D4 helper' }), 'C:/Users/me/code/D4keyHelp-main');
  assert.equal(
    room({ rootPath: 'C:\\Users\\me\\.zcode\\workspace\\9914d4e6-fdba-40c0-b831-659e8cbb3cb9', projectName: 'VirtualOffice' }),
    'C:/Users/me/ZCode/VirtualOffice',
  );
  assert.equal(room({ rootPath: 'C:\\Users\\me\\.zcode\\workspace\\draft-65b4be40-0a52-4c4d-9ee4-3948f3e50afb' }), 'C:/Users/me/ZCode/Scratch');
  assert.equal(room({ rootPath: 'C:\\Users\\me\\.zcode\\workspace\\9914d4e6-fdba-40c0-b831-659e8cbb3cb9' }), 'C:/Users/me/ZCode/Scratch');
  assert.equal(room({}), 'C:/Users/me/ZCode');
});

test('dsh session log: calls, approvals and how the turn ended', () => {
  const log = [
    { type: 'session', version: 4, id: 'session-x', cwd: 'C:\\work\\demo' },
    { type: 'turn/start', seq: 5, time: 1000, data: { turn: 1 } },
    { type: 'tool/call', seq: 7, time: 1100, data: { callId: 'c1', name: 'pwsh', arguments: '{"command":"npm test"}' } },
    { type: 'approval/asked', seq: 8, time: 1101, data: { id: 'ap1', toolName: 'pwsh', callId: 'c1', reason: 'may change things' } },
    { type: 'approval/decided', seq: 9, time: 2000, data: { id: 'ap1', outcome: 'allowed-once' } },
    { type: 'tool/call', seq: 10, time: 2001, data: { callId: 'c2', name: 'write', arguments: '{"file_path":"a.ts"}' } },
    { type: 'tool/result', seq: 12, time: 3000, data: { toolCallId: 'c1', error: { code: 'E' } } },
    { type: 'tool/result', seq: 13, time: 3001, data: { toolCallId: 'c2' } },
    { type: 'turn/end', seq: 14, time: 3002, data: { turn: 1, reason: { kind: 'error' } } },
  ]
    .map((e) => JSON.stringify(e))
    .join('\n');
  const parsed = parseLog(Buffer.from(log));
  assert.equal(parsed.lastSeq, 14);
  assert.equal(parsed.lastTurnEnd, 'error');
  assert.deepEqual(parsed.approvals, []);
  assert.deepEqual(
    parsed.calls.map((c) => [c.name, c.done, c.error]),
    [
      ['pwsh', true, true],
      ['write', true, false],
    ],
  );
});

test('dsh adapter reads a harness home and reports only what changed', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const id = 'session-11111111-2222-3333-4444-555555555555';
  const pcFile = path.join(home, 'storages', 'session_projcache', 'sessions', `${id}.json`);
  const logFile = path.join(home, 'sessions', '--C-work-demo--', id, 'session.v4.jsonl.zstd');
  fs.mkdirSync(path.dirname(pcFile), { recursive: true });
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const writeCache = (open) =>
    fs.writeFileSync(
      pcFile,
      JSON.stringify({
        version: 7,
        record: {
          identity: { cwd: 'C:\\work\\demo' },
          rows: {
            title: { val: 'Add login' },
            modelSelection: { val: { lastUsed: { provider: 'p', model: 'deepseek-flash' } } },
            turnBoundary: { val: { openTurnStartSeq: open ? 20 : null, lastTurn: open ? 2 : 1 } },
            approvalState: { val: { turnOpen: open } },
            userQuestions: { val: { questions: { active: [] } } },
          },
        },
      }),
    );
  const writeLog = (events) =>
    fs.writeFileSync(logFile, zlib.zstdCompressSync(Buffer.from(events.map((e) => JSON.stringify(e)).join('\n'))));
  const head = [
    { type: 'session', version: 4, id, cwd: 'C:\\work\\demo' },
    { type: 'turn/start', seq: 5, time: 1000, data: { turn: 1 } },
    { type: 'tool/call', seq: 7, time: 1100, data: { callId: 'c1', name: 'write', arguments: '{"file_path":"a.ts"}' } },
    { type: 'tool/result', seq: 8, time: 1200, data: { toolCallId: 'c1' } },
    { type: 'turn/end', seq: 9, time: 1300, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  const secondTurn = [
    { type: 'turn/start', seq: 20, time: 2000, data: { turn: 2 } },
    { type: 'tool/call', seq: 22, time: 2100, data: { callId: 'c2', name: 'pwsh', arguments: '{"command":"npm test","description":"Run the tests"}' } },
    { type: 'approval/asked', seq: 23, time: 2101, data: { id: 'ap1', toolName: 'pwsh', callId: 'c2', reason: 'may change things' } },
  ];
  const settled = [
    { type: 'approval/decided', seq: 24, time: 3000, data: { id: 'ap1', outcome: 'allowed-once' } },
    { type: 'tool/result', seq: 26, time: 4000, data: { toolCallId: 'c2', error: { code: 'E' } } },
    { type: 'turn/end', seq: 27, time: 4100, data: { turn: 2, reason: { kind: 'error' } } },
  ];
  let clock = Date.now();
  const adapter = createDshAdapter({ home, tool: 'dsh', toolLabel: 'DSH', now: () => clock });

  writeCache(false);
  writeLog(head);
  let snaps = adapter.poll();
  assert.equal(snaps.length, 1);
  assert.deepEqual(
    (({ state, title, model, cwd }) => ({ state, title, model, cwd }))(snaps[0]),
    { state: 'idle', title: 'Add login', model: 'deepseek-flash', cwd: 'C:/work/demo' },
  );
  assert.deepEqual(snaps[0].activities, []); // 上报器刚启动：不重放历史

  clock += 1_000;
  writeCache(true);
  writeLog([...head, ...secondTurn]);
  snaps = adapter.poll();
  assert.equal(snaps[0].state, 'waiting');
  assert.match(snaps[0].waitingReason, /^approve pwsh/);
  assert.deepEqual(
    snaps[0].activities.map((a) => [a.toolName, a.input.command]),
    [['Bash', 'npm test']],
  );

  clock += 1_000;
  writeCache(false);
  writeLog([...head, ...secondTurn, ...settled]);
  snaps = adapter.poll();
  assert.equal(snaps[0].state, 'idle');
  assert.equal(snaps[0].lastError, 'turn failed');
  assert.deepEqual(
    snaps[0].activities.map((a) => (a.error ? 'error' : a.toolName)),
    ['error'],
  );

  clock += 31 * 60_000;
  assert.deepEqual(adapter.poll(), []); // 太久没动静 → 不再出现，上报器会发 end
});

test('reporter posts only what changed, and rebuilds everything once habblaud answers', async () => {
  let snaps = [];
  let down = true;
  let clock = 0;
  const posted = [];
  const adapter = { name: 'fake', available: () => true, poll: () => snaps };
  const reporter = createReporter({
    adapters: [adapter],
    port: 4747,
    now: () => clock,
    log: () => {},
    fetchImpl: async (_url, init) => {
      if (down) throw new Error('connection refused');
      posted.push(JSON.parse(init.body));
      return { ok: true, status: 200 };
    },
  });

  snaps = [snap()];
  await reporter.tick(); // Habblaud 没开：什么都发不出去，但不报错
  assert.deepEqual(posted, []);

  clock = 6_000;
  down = false;
  await reporter.tick(); // 重试的心跳通了
  assert.deepEqual(posted.map((e) => e.event), ['idle']);

  clock = 7_000;
  await reporter.tick(); // 下一轮把小人重建出来
  assert.deepEqual(posted.map((e) => e.event), ['idle', 'start', 'idle']);

  clock = 8_000;
  await reporter.tick(); // 没有变化 → 安静
  assert.equal(posted.length, 3);
});

test('a failing adapter never makes its characters leave', async () => {
  let broken = false;
  let clock = 0;
  const posted = [];
  const adapter = {
    name: 'flaky',
    available: () => true,
    poll: () => {
      if (broken) throw new Error('database is locked');
      return [snap()];
    },
  };
  const reporter = createReporter({
    adapters: [adapter],
    port: 4747,
    now: () => clock,
    log: () => {},
    fetchImpl: async (_url, init) => {
      posted.push(JSON.parse(init.body));
      return { ok: true, status: 200 };
    },
  });
  await reporter.tick();
  assert.deepEqual(posted.map((e) => e.event), ['start', 'idle']);
  clock = 1_000;
  broken = true;
  await reporter.tick();
  clock = 2_000;
  broken = false;
  await reporter.tick();
  assert.deepEqual(posted.map((e) => e.event), ['start', 'idle']); // 中间没有 end
});

test('remote mode: events go to the server with the token, and the device is the room', async () => {
  const calls = [];
  const logs = [];
  const adapter = { name: 'fake', available: () => true, poll: () => [snap({ cwd: 'C:/Users/me/code/Gymmax' })] };
  const reporter = createReporter({
    adapters: [adapter],
    port: 4747,
    url: 'https://office.example.com/',
    token: 's3cret',
    device: 'MacBook-Pro',
    log: (m) => logs.push(m),
    fetchImpl: async (url, init) => {
      calls.push({ url, auth: init.headers.authorization, body: JSON.parse(init.body) });
      return { ok: true, status: 200 };
    },
  });
  await reporter.tick();
  assert.deepEqual(
    calls.map((c) => c.url),
    ['https://office.example.com/api/external/events', 'https://office.example.com/api/external/events'],
  );
  for (const c of calls) {
    assert.equal(c.auth, 'Bearer s3cret');
    assert.equal(c.body.cwd, 'C:/Devices/MacBook-Pro'); // 原来的项目路径换成了设备
    assert.equal(c.body.title, 'Fix login');
  }
  assert.deepEqual(
    calls.map((c) => c.body.event),
    ['start', 'idle'],
  );
  assert.deepEqual(logs, []); // 走的是 HTTPS，没有告警
});

test('remote mode warns without HTTPS; local mode talks to 127.0.0.1 and sends no token', async () => {
  const logs = [];
  const calls = [];
  const adapter = { name: 'fake', available: () => true, poll: () => [snap()] };
  const fetchImpl = async (url, init) => {
    calls.push({ url, auth: init.headers.authorization });
    return { ok: true, status: 200 };
  };
  await createReporter({ adapters: [adapter], port: 4700, url: 'http://office.example.com', token: 't', device: 'd', log: (m) => logs.push(m), fetchImpl }).tick();
  assert.equal(logs.length, 1);
  assert.match(logs[0], /not HTTPS/);
  assert.equal(calls[0].auth, 'Bearer t');

  calls.length = 0;
  await createReporter({ adapters: [adapter], port: 4700, log: (m) => logs.push(m), fetchImpl }).tick();
  assert.equal(calls[0].url, 'http://127.0.0.1:4700/api/external/events');
  assert.equal(calls[0].auth, undefined);
});

test('device names become something that fits in a path', () => {
  assert.equal(deviceSlug('MacBook Pro'), 'MacBook-Pro');
  assert.equal(deviceSlug('  台式机/书房  '), '台式机-书房');
  assert.equal(deviceSlug('???'), 'device');
});

test('the server address, token and device can come from the environment', () => {
  const a = parseArgs([], { OFFICE_URL: ' https://office.example.com ', OFFICE_TOKEN: ' s3cret ', OFFICE_DEVICE: 'Mac' });
  assert.deepEqual(
    [a.url, a.token, a.device],
    ['https://office.example.com', 's3cret', 'Mac'],
  );
  const b = parseArgs(['--url', 'https://x.example', '--token', 'k', '--device', 'Lab PC']);
  assert.deepEqual(
    [b.url, b.token, b.device],
    ['https://x.example', 'k', 'Lab PC'],
  );
  assert.equal(parseArgs([]).url, undefined); // 没配就是单机模式
});
