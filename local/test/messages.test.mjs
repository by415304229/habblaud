// 远程发消息 + 顶部额度 的测试：node --test "local/test/*.test.mjs"
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDshRpc, readDshUrl } from '../lib/dsh-rpc.mjs';
import { createOfficeClient, isSafeUrl, loadOfficeConfig } from '../lib/office-client.mjs';
import { lastDays, parseQuotaLine, readZCodePlanUsage, stampToMs } from '../lib/plan-usage.mjs';
import { BRIDGE_TITLE, createReporter } from '../reporter.mjs';
import { bridgeState, outboxDir } from '../bridge.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'office-test-'));

// ---------------------------------------------------------------- 上报器：报到、投递、额度

function fakeOffice() {
  const calls = [];
  let reply = () => ({});
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    const route = new URL(url).pathname;
    calls.push({ route, body });
    if (route === '/api/external/events') return { ok: true, status: 200 };
    return { ok: true, status: 200, json: async () => reply(route, body) };
  };
  return { calls, fetchImpl, reply: (f) => (reply = f) };
}

test('the reporter reports which sessions it watches, and delivers and confirms the messages of tools it can reach', async () => {
  const office = fakeOffice();
  const delivered = [];
  const logs = [];
  let clock = 0;
  const all = () => [
    { key: 'dsh:s1', tool: 'dsh', toolLabel: 'DSH', session: 's1', cwd: 'C:/p', title: 'DSH one', state: 'working' },
    { key: 'zcode:z1', tool: 'zcode', toolLabel: 'ZCode', session: 'z1', cwd: 'C:/p', title: 'ZCode one', state: 'idle' },
    { key: 'zcode:z9', tool: 'zcode', toolLabel: 'ZCode', session: 'z9', cwd: 'C:/p', title: `${BRIDGE_TITLE} do not close`, state: 'working' },
    { key: 'strata:t1', tool: 'strata', toolLabel: 'Strata', session: 't1', cwd: 'C:/p', title: 'Strata one', state: 'idle' },
  ];
  const own = (tool) => () => all().filter((s) => s.tool === tool);
  const adapters = [
    {
      name: 'dsh',
      available: () => true,
      poll: own('dsh'),
      inbox: 'direct',
      deliver: async (session, text, id) => {
        if (text === 'boom') throw new Error('dsh is not running (no local address in ~/.dsh/keeper/dsh-url.txt)');
        delivered.push({ session, text, id });
      },
    },
    { name: 'zcode', available: () => true, poll: own('zcode'), inbox: 'remote', planUsage: () => ({ fetchedAt: 1_700_000_000_000, windows: [{ windowMinutes: 1440, usedPercent: 0, resetsAt: 1_700_864_000_000, label: 'MCP' }] }) },
    { name: 'strata', available: () => true, poll: own('strata') },
  ];
  office.reply((route, body) => {
    if (route === '/api/external/inbox' && body.fetch) return { messages: [{ id: 'm-1', session: 's1', text: 'rode os testes' }] };
    if (route === '/api/external/usage') return { ok: true };
    return { messages: [] };
  });
  const reporter = createReporter({ adapters, port: 4747, now: () => clock, log: (m) => logs.push(m), fetchImpl: office.fetchImpl });

  await reporter.tick();
  const routes = (r) => office.calls.filter((c) => c.route === r).map((c) => c.body);
  // Events first (the characters exist), then one roll call per tool that can take messages.
  assert.deepEqual(office.calls.slice(0, 4).map((c) => c.route), ['/api/external/events', '/api/external/events', '/api/external/events', '/api/external/events']);
  assert.deepEqual(routes('/api/external/inbox'), [
    { tool: 'dsh', sessions: ['s1'], fetch: true },
    { tool: 'zcode', sessions: ['z1'], fetch: false }, // the bridge's own session is left out; ZCode messages are taken by the bridge and the hooks
  ]);
  assert.deepEqual(delivered, [{ session: 's1', text: 'rode os testes', id: 'm-1' }]);
  assert.deepEqual(routes('/api/external/inbox/ack'), [{ tool: 'dsh', session: 's1', results: [{ id: 'm-1', ok: true }] }]);
  assert.deepEqual(routes('/api/external/usage'), [{ tool: 'zcode', windows: [{ windowMinutes: 1440, usedPercent: 0, resetsAt: 1_700_864_000_000, label: 'MCP' }], fetchedAt: 1_700_000_000_000 }]);
  assert.ok(logs.includes('[reporter] message m-1 delivered to dsh:s1'));

  // Strata has no way to take messages here: never in the roll call.
  assert.ok(!routes('/api/external/inbox').some((b) => b.tool === 'strata'));
  // The bridge's own session never reaches the office as a character.
  assert.ok(!routes('/api/external/events').some((e) => e.session === 'z9'));

  // Nothing new before the next roll call; then the roll call again, without repeating the usage reading.
  clock = 1_000;
  office.calls.length = 0;
  await reporter.tick();
  assert.deepEqual(office.calls, []);
  clock = 4_000;
  await reporter.tick();
  assert.deepEqual(routes('/api/external/inbox').map((b) => [b.tool, b.fetch]), [
    ['dsh', true],
    ['zcode', false],
  ]);
  assert.deepEqual(routes('/api/external/usage'), []);

  // A message that cannot be delivered comes back as a failure with the reason.
  office.calls.length = 0;
  office.reply((route, body) => ({ messages: route === '/api/external/inbox' && body.fetch ? [{ id: 'm-2', session: 's1', text: 'boom' }] : [] }));
  clock = 8_000;
  await reporter.tick();
  assert.deepEqual(routes('/api/external/inbox/ack'), [{ tool: 'dsh', session: 's1', results: [{ id: 'm-2', ok: false, error: 'dsh is not running (no local address in ~/.dsh/keeper/dsh-url.txt)' }] }]);
});

test('when the office is down nothing is rolled up; once it answers the roll call follows the rebuilt characters', async () => {
  let down = true;
  let clock = 0;
  const calls = [];
  const adapter = { name: 'dsh', available: () => true, poll: () => [{ key: 'dsh:s1', tool: 'dsh', session: 's1', cwd: 'C:/p', title: 'one', state: 'idle' }], inbox: 'direct', deliver: async () => {} };
  const reporter = createReporter({
    adapters: [adapter],
    port: 4747,
    now: () => clock,
    log: () => {},
    fetchImpl: async (url, init) => {
      if (down) throw new Error('connection refused');
      calls.push(new URL(url).pathname);
      return { ok: true, status: 200, json: async () => ({ messages: [] }) };
    },
  });
  await reporter.tick();
  assert.deepEqual(calls, []);
  clock = 6_000;
  down = false;
  await reporter.tick(); // the round it answers again only rebuilds the character (the retry heartbeat)
  assert.deepEqual(calls, ['/api/external/events']);
  calls.length = 0;
  clock = 7_000;
  await reporter.tick(); // the next one rebuilds it, then rolls call
  assert.deepEqual(calls, ['/api/external/events', '/api/external/events', '/api/external/inbox']);
});

// ---------------------------------------------------------------- dsh 的 RPC

test('dsh: the local address and token are read from its url file, the session cookie from the first visit, the prompt goes to /api/session/prompt', async () => {
  const home = tmp();
  try {
    fs.mkdirSync(path.join(home, '.dsh', 'keeper'), { recursive: true });
    fs.writeFileSync(path.join(home, '.dsh', 'keeper', 'dsh-url.txt'), '本机：http://127.0.0.1:3080/?token=SECRET-TOKEN\n固定入口：https://dsh.example.com/?token=OTHER\n');
    assert.deepEqual(readDshUrl(path.join(home, '.dsh', 'keeper', 'dsh-url.txt')), { origin: 'http://127.0.0.1:3080', token: 'SECRET-TOKEN' });
    assert.equal(readDshUrl(path.join(home, 'nowhere')), undefined);

    const calls = [];
    let cookie = 'dsh_session=first';
    const fetchImpl = async (url, init) => {
      calls.push({ url: String(url), method: init.method, cookie: init.headers?.cookie, body: init.body ? JSON.parse(init.body) : undefined });
      if (init.method === 'GET') return { status: 303, headers: { getSetCookie: () => [`${cookie}; Path=/; HttpOnly`] } };
      if (init.headers.cookie !== cookie) return { ok: false, status: 401, text: async () => '' };
      const args = JSON.parse(init.body).payload.args;
      if (args._request) return { ok: true, status: 200, text: async () => JSON.stringify({ type: 'client-reply', payload: { ok: true, result: { items: [{ sessionId: 's1', running: true, cwd: 'C:/p' }] } } }) };
      return { ok: true, status: 200, text: async () => JSON.stringify({ type: 'client-reply', payload: { ok: true, result: { accepted: true } } }) };
    };
    const rpc = createDshRpc({ home, fetchImpl, now: () => 1_000 });
    assert.deepEqual(await rpc.list(), [{ id: 's1', running: true, cwd: 'C:/p' }]);
    assert.equal(calls[0].url, 'http://127.0.0.1:3080/?token=SECRET-TOKEN');
    assert.equal(calls[1].url, 'http://127.0.0.1:3080/api/session/list');
    assert.deepEqual(calls[1].body.payload, { args: { _request: {} } });

    assert.equal(await rpc.prompt('s1', 'olá'), true);
    const sent = calls[2];
    assert.equal(sent.url, 'http://127.0.0.1:3080/api/session/prompt');
    assert.equal(sent.cookie, 'dsh_session=first'); // the cookie is reused, not asked for again
    assert.equal(sent.body.type, 'client-request');
    assert.equal(sent.body.method, 'session/prompt');
    const { requestId, sessionId, mode, content, clientTimeZone } = sent.body.payload.args.request;
    assert.deepEqual({ requestId, sessionId, mode, content }, { requestId: 'office-rs', sessionId: 's1', mode: 'queue', content: [{ type: 'text', text: 'olá' }] });
    assert.equal(typeof clientTimeZone, 'string');

    // dsh restarted (new token): the old cookie is refused once, a new one is taken and the call goes through.
    cookie = 'dsh_session=second';
    const before = calls.length;
    assert.equal(await rpc.prompt('s1', 'de novo', { requestId: 'm-9', mode: 'steer' }), true);
    const after = calls.slice(before).map((c) => [c.method, c.cookie]);
    assert.deepEqual(after, [
      ['POST', 'dsh_session=first'],
      ['GET', undefined],
      ['POST', 'dsh_session=second'],
    ]);
    assert.deepEqual(calls[calls.length - 1].body.payload.args.request, { requestId: 'm-9', sessionId: 's1', mode: 'steer', content: [{ type: 'text', text: 'de novo' }], clientTimeZone });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('dsh: refusals become errors that say why, without the token', async () => {
  const home = tmp();
  try {
    fs.mkdirSync(path.join(home, '.dsh', 'keeper'), { recursive: true });
    fs.writeFileSync(path.join(home, '.dsh', 'keeper', 'dsh-url.txt'), '本机：http://127.0.0.1:3080/?token=SECRET-TOKEN\n');
    const refuse = {
      GET: async () => ({ status: 303, headers: { getSetCookie: () => ['dsh_session=x; Path=/'] } }),
      POST: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ type: 'client-reply', payload: { ok: false, error: { code: 'session/not-found', message: 'no such session' } } }) }),
    };
    const byMethod = (table) => (url, init) => table[init.method](url, init);
    await assert.rejects(createDshRpc({ home, fetchImpl: byMethod(refuse) }).prompt('nope', 'oi'), { message: 'dsh refused session/prompt: session/not-found: no such session' });
    const gone = { GET: async () => ({ status: 303, headers: { getSetCookie: () => ['dsh_session=x; Path=/'] } }), POST: async () => ({ ok: false, status: 404, text: async () => 'nope' }) };
    await assert.rejects(createDshRpc({ home, fetchImpl: byMethod(gone) }).prompt('s1', 'oi'), { message: 'dsh refused session/prompt (HTTP 404)' });
    fs.rmSync(path.join(home, '.dsh', 'keeper', 'dsh-url.txt'));
    await assert.rejects(createDshRpc({ home, fetchImpl: byMethod(refuse) }).prompt('s1', 'oi'), { message: /dsh is not running/ });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 办公室的收件箱（转交器和钩子用的那一半）

test('office client: the address and token come from the environment or the reporter config; only https or localhost; three calls', async () => {
  const home = tmp();
  try {
    assert.equal(loadOfficeConfig({ home, env: {} }), undefined);
    fs.writeFileSync(path.join(home, '.office-reporter.env'), '# office\nOFFICE_URL="https://office.example.com/"\nOFFICE_TOKEN=tok-1\n');
    assert.deepEqual(loadOfficeConfig({ home, env: {} }), { url: 'https://office.example.com', token: 'tok-1' });
    assert.deepEqual(loadOfficeConfig({ home, env: { OFFICE_URL: 'http://127.0.0.1:4747', OFFICE_TOKEN: '' } }), { url: 'http://127.0.0.1:4747', token: 'tok-1' });
    assert.equal(isSafeUrl('https://office.example.com'), true);
    assert.equal(isSafeUrl('http://127.0.0.1:4747'), true);
    assert.equal(isSafeUrl('http://192.168.1.9:4747'), false);
    assert.throws(() => createOfficeClient({ url: 'http://192.168.1.9:4747', token: 't' }), /must be https/);

    const calls = [];
    let answer = { messages: [{ id: 'm-1', session: 'z1', text: 'oi' }, { bad: true }] };
    const client = createOfficeClient({
      url: 'https://office.example.com',
      token: 'tok-1',
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), auth: init.headers.authorization, body: JSON.parse(init.body) });
        if (String(url).endsWith('/ack')) return { ok: false, status: 403, json: async () => ({}) };
        return { ok: true, status: 200, json: async () => answer };
      },
    });
    assert.equal(client.url, 'office.example.com');
    assert.deepEqual(await client.inbox('zcode', []), []);
    assert.deepEqual(await client.inbox('zcode', ['z1', 'z2'], false), [{ id: 'm-1', session: 'z1', text: 'oi' }]);
    assert.deepEqual(calls[0], { url: 'https://office.example.com/api/external/inbox', auth: 'Bearer tok-1', body: { tool: 'zcode', sessions: ['z1', 'z2'], fetch: false } });
    await client.usage('zcode', [{ windowMinutes: 1440, usedPercent: 0, label: 'MCP' }], 5);
    assert.deepEqual(calls[1].body, { tool: 'zcode', windows: [{ windowMinutes: 1440, usedPercent: 0, label: 'MCP' }], fetchedAt: 5 });
    await assert.rejects(client.ack('zcode', 'z1', [{ id: 'm-1', ok: true }]), { message: 'office refused /api/external/inbox/ack (HTTP 403)' });
    const down = createOfficeClient({ url: 'https://office.example.com', token: 'tok-1', fetchImpl: async () => { throw new Error('x', { cause: { code: 'ECONNREFUSED' } }); } });
    await assert.rejects(down.inbox('zcode', ['z1']), { message: 'office not reachable (ECONNREFUSED)' });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 顶部那张卡：ZCode 的额度

test('the quota line ZCode logs becomes one daily window; the newest line of today (or yesterday) wins', () => {
  const line = (used, limit, at, extra = {}) =>
    `[${at}] [info] [pid:1] [main] [host-log] (local-1) [host] [x] [usage] 官方 MCP 额度响应 ${JSON.stringify({ durationMs: 74, status: 200, url: 'https://zcode.z.ai/api/v1/mcp/usage', body: JSON.stringify({ code: 0, msg: '', data: { server_time: 1797953675, next_refresh_at: 1797955200, level: 'max', total_usage: { used, limit, remaining: limit - used } }, logid: 'x' }), ...extra })}`;
  assert.deepEqual(parseQuotaLine(line(0, 1000, '2026-12-22 23:33:58.491')), {
    fetchedAt: new Date(2026, 11, 22, 23, 33, 58, 491).getTime(),
    windows: [{ windowMinutes: 1440, usedPercent: 0, label: 'MCP', resetsAt: 1_797_955_200_000 }],
  });
  assert.deepEqual(parseQuotaLine(line(37, 200, '2026-12-22 08:00:00')).windows, [{ windowMinutes: 1440, usedPercent: 18.5, label: 'MCP', resetsAt: 1_797_955_200_000 }]);
  assert.equal(parseQuotaLine(line(5, 4, '2026-12-22 08:00:00')).windows[0].usedPercent, 100); // never above 100
  assert.equal(parseQuotaLine(line(1, 1000, '2026-12-22 08:00:00', { status: 500 })), undefined);
  assert.equal(parseQuotaLine('not a line'), undefined);
  assert.equal(parseQuotaLine('[2026-12-22 08:00:00.000] 官方 MCP 额度响应 {"body":"not json"}'), undefined);
  assert.equal(parseQuotaLine('[2026-12-22 08:00:00.000] something else {"body":"{}"}'), undefined);
  assert.equal(stampToMs(STAMP_MATCH('[2026-01-02 03:04:05]')), new Date(2026, 0, 2, 3, 4, 5, 0).getTime());
  assert.equal(stampToMs(STAMP_MATCH('[2026-01-02 03:04:05.007]')), new Date(2026, 0, 2, 3, 4, 5, 7).getTime());

  const home = tmp();
  try {
    fs.mkdirSync(path.join(home, '.zcode', 'v2', 'logs'), { recursive: true });
    const today = lastDays(new Date(2026, 11, 22, 0, 30).getTime(), 2);
    assert.deepEqual(today, ['2026-12-22', '2026-12-21']);
    fs.writeFileSync(path.join(home, '.zcode', 'v2', 'logs', '2026-12-21.log'), `${line(900, 1000, '2026-12-21 23:59:24.641')}\n`);
    // Just after midnight today's file has no reading yet: yesterday's last one is used.
    assert.deepEqual(readZCodePlanUsage({ home, now: () => new Date(2026, 11, 22, 0, 30).getTime() }), parseQuotaLine(line(900, 1000, '2026-12-21 23:59:24.641')));
    fs.writeFileSync(path.join(home, '.zcode', 'v2', 'logs', '2026-12-22.log'), `${line(3, 1000, '2026-12-22 00:01:10.295')}\n${line(4, 1000, '2026-12-22 00:02:10.295')}\n`);
    assert.equal(readZCodePlanUsage({ home, now: () => new Date(2026, 11, 22, 0, 30).getTime() }).windows[0].usedPercent, 0.4);
    // A tail that cuts the first line is fine: the newest complete line is found.
    const whole = fs.readFileSync(path.join(home, '.zcode', 'v2', 'logs', '2026-12-22.log'), 'utf8');
    const cut = whole.slice(40);
    assert.equal(readZCodePlanUsage({ home, now: () => new Date(2026, 11, 22, 0, 30).getTime(), readFile: () => cut }).windows[0].usedPercent, 0.4);
    assert.equal(readZCodePlanUsage({ home, now: () => new Date(2027, 0, 9).getTime() }), undefined); // nothing from those days
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

function STAMP_MATCH(s) {
  return /^\[(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?\]/.exec(s);
}

// ---------------------------------------------------------------- 转交器的心跳

test('the bridge is alive while its heartbeat file is fresh', () => {
  const home = tmp();
  try {
    assert.deepEqual(bridgeState(home, () => 100_000), { alive: false });
    fs.mkdirSync(outboxDir(home), { recursive: true });
    fs.writeFileSync(path.join(outboxDir(home), 'bridge.json'), JSON.stringify({ pid: 42, at: 90 }));
    assert.deepEqual(bridgeState(home, () => 100_000), { alive: true, pid: 42, age: 10 });
    assert.deepEqual(bridgeState(home, () => 200_000), { alive: false, pid: 42, age: 110 });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- ZCode 的钩子（转交器不在时的兜底）

import { handleHook } from '../hooks/zcode.mjs';
import { installZCodeHooks, removeZCodeHooks, zcodeHooksState } from '../lib/zcode-hooks.mjs';

test('the ZCode hook: a stop continues with the office message (at most three times per turn); the next prompt carries the waiting one', async () => {
  const stateFile = path.join(tmp(), 'state.json');
  const acked = [];
  let queued = [];
  const client = {
    inbox: async (tool, sessions, fetch) => {
      assert.deepEqual([tool, sessions, fetch], ['zcode', ['z1'], true]);
      const [m, ...rest] = queued;
      queued = rest;
      return m ? [m] : [];
    },
    ack: async (tool, session, results) => {
      acked.push(`${session}:${results[0].id}:${results[0].ok}`);
    },
  };
  const stop = (stop_hook_active) => handleHook({ hook_event_name: 'Stop', session_id: 'z1', stop_hook_active, transcript_path: '/x' }, { client, stateFile });
  const prompt = () => handleHook({ hook_event_name: 'UserPromptSubmit', session_id: 'z1', prompt: 'e aí' }, { client, stateFile });

  assert.equal(await handleHook('not json', { client, stateFile }), undefined);
  assert.equal(await handleHook({ hook_event_name: 'PreToolUse', session_id: 'z1' }, { client, stateFile }), undefined);
  assert.equal(await stop(false), undefined); // nothing waiting: say nothing (the session just stops)
  assert.deepEqual(acked, []);

  queued = ['first', 'second', 'third', 'fourth'].map((text, i) => ({ id: `m-${i + 1}`, session: 'z1', text }));
  const first = await stop(false);
  assert.equal(first.decision, 'block');
  assert.match(first.reason, /^\[Message from the Habblaud office[^\n]*\]\nfirst$/);
  assert.match((await stop(true)).reason, /\nsecond$/);
  assert.match((await stop(true)).reason, /\nthird$/);
  assert.equal(await stop(true), undefined); // ZCode only listens three times: leave the rest for the next prompt
  assert.deepEqual(acked, ['z1:m-1:true', 'z1:m-2:true', 'z1:m-3:true']);
  assert.match((await prompt()).additionalContext, /^\[A message from the Habblaud office[^\n]*\]\nfourth$/);
  assert.equal(await prompt(), undefined);
  assert.equal(acked.length, 4);
  queued = [{ id: 'm-5', session: 'z1', text: 'fifth' }];
  assert.match((await stop(false)).reason, /\nfifth$/); // a stop that is not a continuation is a new turn: the count starts over
  assert.equal(acked[4], 'z1:m-5:true');
});

test('the ZCode hooks are added next to the ones already there (with a backup), added once, and taken out again', () => {
  const dir = tmp();
  try {
    const configFile = path.join(dir, 'config.json');
    const other = { hooks: [{ type: 'process', command: 'node', args: ['other.mjs', '--hook'], timeoutMs: 30000 }] };
    fs.writeFileSync(configFile, `${JSON.stringify({ mcp: { servers: { x: { command: 'x' } } }, hooks: { enabled: true, events: { Stop: [other] } } }, null, 2)}\n`);
    const target = { configFile, node: 'C:/node.exe', script: 'C:/repo/local/hooks/zcode.mjs', now: () => Date.UTC(2026, 11, 22) };
    const r = installZCodeHooks(target);
    assert.equal(r.changed, true);
    assert.ok(fs.existsSync(r.backup));
    const after = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    assert.deepEqual(after.mcp, { servers: { x: { command: 'x' } } });
    assert.equal(after.hooks.events.Stop.length, 2);
    assert.deepEqual(after.hooks.events.Stop[0], other); // someone else's hook is untouched, and stays first
    assert.deepEqual(after.hooks.events.Stop[1], { hooks: [{ type: 'process', command: 'C:/node.exe', args: ['C:/repo/local/hooks/zcode.mjs'], timeoutMs: 20_000 }] });
    assert.deepEqual(after.hooks.events.UserPromptSubmit, [after.hooks.events.Stop[1]]);
    assert.ok(fs.readFileSync(configFile, 'utf8').startsWith('{\n  "mcp"')); // same indentation
    assert.equal(JSON.parse(fs.readFileSync(r.backup, 'utf8')).hooks.events.Stop.length, 1); // the backup is the old file
    assert.equal(installZCodeHooks(target).changed, false); // already there: nothing to do
    assert.deepEqual(zcodeHooksState(target), { enabled: true, events: ['Stop', 'UserPromptSubmit'] });

    assert.equal(removeZCodeHooks({ configFile, script: 'C:/repo/local/hooks/zcode.mjs' }).changed, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(configFile, 'utf8')), { mcp: { servers: { x: { command: 'x' } } }, hooks: { enabled: true, events: { Stop: [other] } } });
    assert.deepEqual(zcodeHooksState(target), { enabled: true, events: [] });
    assert.equal(removeZCodeHooks({ configFile, script: 'C:/repo/local/hooks/zcode.mjs' }).changed, false);

    // No ZCode config yet: one is created holding just the hooks; a broken file is left alone.
    const fresh = path.join(dir, 'fresh.json');
    assert.equal(installZCodeHooks({ configFile: fresh, node: 'n', script: 's' }).backup, undefined);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(fresh, 'utf8'))), ['hooks']);
    const broken = path.join(dir, 'broken.json');
    fs.writeFileSync(broken, '{ not json');
    assert.throws(() => installZCodeHooks({ configFile: broken, node: 'n', script: 's' }));
    assert.equal(fs.readFileSync(broken, 'utf8'), '{ not json');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
