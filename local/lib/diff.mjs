// 把「这一轮看到的会话快照」翻译成发给 Habblaud 的外部事件。纯函数，不碰文件和网络。
//
// prev    上一轮之后 Habblaud 那边记得的状态（Map<key, Sent>，会被原地更新）
// snaps   适配器这一轮给出的快照（AgentSnapshot[]）
// 返回 ExternalEvent[]，字段见 server/sources/external/source.ts：
//   { tool, toolLabel?, session, event, cwd?, title?, model?, text?, kind?, detail?, toolName?, input?, tokensIn?, tokensOut? }

const cut = (s, n) => {
  const t = String(s ?? '').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** 累计 token 有没有涨（上一轮还没读到数也算涨了）。 */
const grew = (a, b) => !!a && (!b || a.tokensIn > b.tokensIn || a.tokensOut > b.tokensOut);

/** 每个事件都带的基础字段：Habblaud 重启后，任何一个事件都能把小人按原样建回来。 */
export function baseOf(s) {
  return {
    tool: s.tool,
    toolLabel: s.toolLabel,
    session: s.session,
    cwd: s.cwd,
    title: cut(s.title, 120) || undefined,
    model: cut(s.model, 100) || undefined,
    // 这个会话到现在的累计 token（usage = { tokensIn, tokensOut }，适配器读得到才有）
    ...(s.usage ? { tokensIn: s.usage.tokensIn, tokensOut: s.usage.tokensOut } : {}),
  };
}

/** 一次工具调用 → `activity` 事件。有 toolName 就按 Claude Code 的工具格式描述，否则用 kind + text。 */
export function activityEvent(base, a) {
  if (a.error) return { ...base, event: 'activity', kind: 'error', text: cut(a.text ?? `${a.toolName} failed`, 46) };
  if (a.toolName) return { ...base, event: 'activity', toolName: a.toolName, input: a.input ?? {} };
  return {
    ...base,
    event: 'activity',
    kind: a.kind ?? 'other',
    text: cut(a.text, 46) || '…',
    detail: a.detail ? cut(a.detail, 300) : undefined,
  };
}

/** 小人刚进场（或 Habblaud 不知道它）时，用来同步当前状态的那个事件。 */
function enterEvent(base, s) {
  if (s.state === 'waiting') return { ...base, event: 'waiting', text: cut(s.waitingReason, 46) };
  if (s.state === 'working') {
    return s.activity && !s.activity.error ? activityEvent(base, s.activity) : { ...base, event: 'prompt', text: cut(s.title, 46) };
  }
  return { ...base, event: 'idle' };
}

/** Habblaud 那边记得的这个会话：状态，以及最后一次跟它提起这个会话的时间（心跳用）。 */
function sentOf(s, lastSentAt) {
  return {
    key: s.key,
    tool: s.tool,
    toolLabel: s.toolLabel,
    session: s.session,
    cwd: s.cwd,
    title: s.title,
    model: s.model,
    state: s.state,
    waitingReason: s.waitingReason,
    activityKey: s.activity?.key,
    usage: s.usage,
    lastSentAt,
  };
}

/**
 * 比较前后两轮，产出需要发送的事件。快照里没出现的会话 → `end`。
 * 快照字段：state ('idle'|'working'|'waiting')、waitingReason?、activity?（当前或最近一次调用）、
 * activities?（这一轮新观察到的调用，按顺序，各发一次）、lastError?（回合以失败收尾时的说明）。
 */
export function diffEvents(prev, snaps, now) {
  const events = [];
  const seen = new Set();

  for (const s of snaps) {
    seen.add(s.key);
    const base = baseOf(s);
    const p = prev.get(s.key);
    const first = events.length;

    if (!p) {
      events.push({ ...base, event: 'start' }, enterEvent(base, s));
      prev.set(s.key, sentOf(s, now));
      continue;
    }

    let toldActivity = false;
    for (const a of s.activities ?? []) {
      events.push(activityEvent(base, a));
      toldActivity = toldActivity || a.key === s.activity?.key;
    }

    if (s.state !== p.state) {
      if (s.state === 'working') {
        // 有新调用就报调用；没有的话：闲置 → 干活是新任务，等你 → 干活只是批完了接着做
        if (!toldActivity) {
          const freshCall = s.activity && !s.activity.error && s.activity.key !== p.activityKey;
          events.push(
            freshCall
              ? activityEvent(base, s.activity)
              : p.state === 'waiting'
                ? { ...base, event: 'activity', kind: 'think', text: 'approved, back to work' }
                : { ...base, event: 'prompt', text: cut(s.title, 46) },
          );
        }
      } else if (s.state === 'idle') {
        if (s.lastError) events.push({ ...base, event: 'activity', kind: 'error', text: cut(s.lastError, 46) });
        events.push({ ...base, event: 'idle' });
      } else {
        events.push({ ...base, event: 'waiting', text: cut(s.waitingReason, 46) });
      }
    } else if (s.state === 'waiting') {
      if (s.waitingReason !== p.waitingReason) events.push({ ...base, event: 'waiting', text: cut(s.waitingReason, 46) });
    } else if (s.state === 'working' && !toldActivity && s.activity && !s.activity.error && s.activity.key !== p.activityKey) {
      events.push(activityEvent(base, s.activity));
    }
    // 用量涨了而别的没变：干活中的会话补一个事件把新数字带过去（闲置的等下一回合，不为刷数字打扰）
    if (events.length === first && s.state === 'working' && grew(s.usage, p.usage)) {
      events.push({ ...base, event: 'activity', kind: 'think', text: 'still working' });
    }
    // 只有真的发了事件才记时间：心跳按「多久没说话」算
    prev.set(s.key, sentOf(s, events.length > first ? now : p.lastSentAt));
  }

  for (const [key, p] of prev) {
    if (seen.has(key)) continue;
    events.push({ tool: p.tool, toolLabel: p.toolLabel, session: p.session, cwd: p.cwd, title: p.title, model: p.model, event: 'end' });
    prev.delete(key);
  }
  return events;
}

/**
 * 心跳：Habblaud 规定会话 30 分钟没事件就离场，所以太久没说话的会话补发一个当前状态。
 * 状态没变时 Habblaud 直接返回（不会重置计时），闲着的小人不会有任何动静。
 */
export function heartbeatEvents(prev, now, everyMs) {
  const events = [];
  for (const p of prev.values()) {
    if (now - p.lastSentAt < everyMs) continue;
    const base = { tool: p.tool, toolLabel: p.toolLabel, session: p.session, cwd: p.cwd, title: p.title, model: p.model };
    if (p.state === 'working') events.push({ ...base, event: 'activity', kind: 'think', text: 'still working' });
    else if (p.state === 'waiting') events.push({ ...base, event: 'waiting', text: cut(p.waitingReason, 46) });
    else events.push({ ...base, event: 'idle' });
    p.lastSentAt = now;
  }
  return events;
}
