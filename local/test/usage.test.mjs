import test from 'node:test';
import assert from 'node:assert/strict';
import { diffEvents } from '../lib/diff.mjs';
import { dshTokens, zcodeTokens } from '../lib/usage.mjs';

test('ZCode 的 input_tokens 已经含缓存：直接用，不再加', () => {
  assert.deepEqual(zcodeTokens({ input: 83295, output: 2366 }), { tokensIn: 83295, tokensOut: 2366 });
  assert.equal(zcodeTokens({ input: 0, output: 0 }), undefined, '没有用量就不报（Habblaud 那边保持 0）');
  assert.equal(zcodeTokens(null), undefined);
});

test('dsh / Strata 的 uncachedInputTokens 不含缓存：把缓存读写加进去', () => {
  assert.deepEqual(dshTokens({ uncachedInputTokens: 100, outputTokens: 20, cacheReadTokens: 900, cacheWriteTokens: 50 }), { tokensIn: 1050, tokensOut: 20 });
  assert.deepEqual(dshTokens({ uncachedInputTokens: 7, outputTokens: 3 }), { tokensIn: 7, tokensOut: 3 });
  assert.equal(dshTokens({ uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }), undefined);
  assert.equal(dshTokens(undefined), undefined);
});

const snap = (over = {}) => ({
  key: 'zcode:s1',
  tool: 'zcode',
  toolLabel: 'ZCode',
  session: 's1',
  cwd: 'C:/Devices/pc/proj',
  title: 't',
  state: 'working',
  activity: { key: 'c1', toolName: 'Bash', input: {} },
  activities: [],
  ...over,
});

test('每个事件都带上会话的累计 token', () => {
  const prev = new Map();
  const events = diffEvents(prev, [snap({ usage: { tokensIn: 1000, tokensOut: 50 } })], 1);
  assert.deepEqual(
    events.map((e) => [e.event, e.tokensIn, e.tokensOut]),
    [
      ['start', 1000, 50],
      ['activity', 1000, 50],
    ]
  );
  assert.deepEqual(diffEvents(new Map(), [snap()], 1).every((e) => e.tokensIn === undefined), true, '读不到用量的会话不带这两个字段');
});

test('只有用量涨了：干活中的会话补一个事件；闲置的等下一回合', () => {
  const prev = new Map();
  diffEvents(prev, [snap({ usage: { tokensIn: 1000, tokensOut: 50 } })], 1);
  assert.deepEqual(diffEvents(prev, [snap({ usage: { tokensIn: 1000, tokensOut: 50 } })], 2), [], '什么都没变就什么都不发');

  const more = diffEvents(prev, [snap({ usage: { tokensIn: 1400, tokensOut: 80 } })], 3);
  assert.equal(more.length, 1);
  assert.equal(more[0].event, 'activity');
  assert.equal(more[0].tokensIn, 1400);

  const idle = new Map();
  diffEvents(idle, [snap({ state: 'idle', activity: undefined, usage: { tokensIn: 10, tokensOut: 1 } })], 1);
  assert.deepEqual(diffEvents(idle, [snap({ state: 'idle', activity: undefined, usage: { tokensIn: 900, tokensOut: 70 } })], 2), [], '闲置时不为刷数字发事件');
  // 但闲置的会话一旦有别的事件（这里是来了个新调用），带上去的还是最新的数
  const wake = diffEvents(idle, [snap({ state: 'working', usage: { tokensIn: 900, tokensOut: 70 } })], 3);
  assert.equal(wake[0].event, 'activity');
  assert.equal(wake[0].tokensIn, 900);
});
