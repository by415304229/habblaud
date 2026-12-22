// dsh / Strata 适配器：读 DeepSeek Harness 落在磁盘上的状态，把每个活跃会话压成一份快照。
// 同一套代码按 home 参数化：dsh 用 ~/.dsh，Strata 桌面版用 ~/.strata/data/agent/home。
//
// 用到的信号（2026-12 在 dsh 0.3.0-rc.2 上核实）：
//   storages/session_projcache/sessions/<id>.json   明文，每个事件都会重写
//     record.identity.cwd                           工作目录
//     rows.title.val                                标题
//     rows.modelSelection.val.lastUsed.model        模型
//     rows.turnBoundary.val.openTurnStartSeq        非空 = 回合进行中
//     rows.userQuestions.val.questions.active       非空 = 在等你回答
//     rows.turnBoundary.val.lastTurn                跑过几个回合（0 = 开了没用过）
//   sessions/<编码后的 cwd>/<id>/session.vN.jsonl.zstd   会话日志（zstd 压缩的 JSONL）
//     tool/result   message.toolCallId / message.content / message.isError   结果到了才算结束
//     approval/asked {id, toolName, reason}         等你批准；approval/decided 到了才算结束
//     turn/end       reason.kind                    completed / error
//     user/message   source.kind === 'user' 的才是你说的（其余是运行时注入的提醒）
//     assistant/message  message.content[]：reasoning / text / tool-call 块
//
// 终端（见 lib/transcript.mjs）：新出现的对话翻成 Claude Code 的 transcript 行，由上报器传给 Habblaud。
//
// 磁盘上没有进程号：「在线」是按最近活动时间推定的，默认 30 分钟没动静就当它走了。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { assistantTextLine, systemLine, thinkingLine, toolResultLine, toolUseLine, userLine } from '../lib/transcript.mjs';
import { dshTokens } from '../lib/usage.mjs';

const MAX_LOG_BYTES = 64 * 1024 * 1024;
const MAX_VALUE = 200;
/** 一条命令跑了多久之后提示一次（分钟） */
const WAIT_MARKS = [1, 5, 15];
/** 会话刚上桌时，往终端里补最近多少条对话事件。 */
const BACKFILL_EVENTS = 50;
const LOG_FILE = /^session\.v(\d+)\.jsonl(\.zstd)?$/i;

/** dsh 的工具名 → Claude Code 的工具名 + 入参挑选（Habblaud 按 Claude Code 的格式描述活动）。 */
const TOOL_RULES = [
  [/^(pwsh|bash|sh|shell|powershell|command|exec)$/, 'Bash', (a) => ({ command: a.command, description: a.description })],
  [/^(read|read_file|view|view_file)$/, 'Read', (a) => ({ file_path: a.file_path ?? a.path })],
  [/^(write|write_file|create_file)$/, 'Write', (a) => ({ file_path: a.file_path ?? a.path })],
  [/^(edit|edit_file|str_replace)$/, 'Edit', (a) => ({ file_path: a.file_path ?? a.path })],
  [/^apply_patch$/, 'Edit', () => ({})],
  [/^grep$/, 'Grep', (a) => ({ pattern: a.pattern, path: a.path })],
  [/^glob$/, 'Glob', (a) => ({ pattern: a.pattern })],
  [/^(web_fetch|fetch)$/, 'WebFetch', (a) => ({ url: a.url })],
  [/^web_search$/, 'WebSearch', (a) => ({ query: Array.isArray(a.queries) ? a.queries.join('; ') : a.query })],
  [/^(subagent|delegate|spawn_agent|task)$/, 'Agent', (a) => ({ description: a.description ?? a.task ?? a.prompt })],
];

const cut = (s, n) => {
  const t = String(s ?? '').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const toSlash = (p) => String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '');

/** dsh 的一段内容（字符串，或 {type:'text', text} 块的数组）→ 文字；没有文字就返回 undefined。 */
export function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  const parts = content.map((b) => (b?.type === 'text' && typeof b.text === 'string' ? b.text : '')).filter(Boolean);
  return parts.length ? parts.join('\n') : undefined;
}

/** 终端里一次调用怎么显示：认得的工具用 Claude Code 的名字和字段（Read / Edit 的相对路径靠它们），认不得的保留 dsh 的名字。 */
export function terminalTool(call) {
  const rule = TOOL_RULES.find(([re]) => re.test(call.name));
  const picked = {};
  if (rule) {
    for (const [k, v] of Object.entries(rule[2](call.args))) if (typeof v === 'string' && v.trim()) picked[k] = v;
  }
  return { name: rule && Object.keys(picked).length ? rule[1] : call.name, input: { ...call.args, ...picked } };
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined; // 正在被重写：这一轮先用上一轮的
  }
}

function parseArgs(raw) {
  if (typeof raw !== 'string') return raw && typeof raw === 'object' ? raw : {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

/** 认不出的工具：只留几个短的字符串字段当说明，长内容（文件正文、补丁）一概不带。 */
function summarize(args) {
  return cut(
    Object.entries(args)
      .filter(([, v]) => typeof v === 'string' && v.length <= 120)
      .slice(0, 3)
      .map(([k, v]) => `${k}=${v}`)
      .join(' '),
    300,
  );
}

function toActivity(call) {
  if (call.error) return { key: `${call.key}#error`, error: true, text: `${call.name} failed` };
  const rule = TOOL_RULES.find(([re]) => re.test(call.name));
  if (!rule) return { key: call.key, kind: 'other', text: `using ${call.name}`, detail: summarize(call.args) || undefined };
  const input = {};
  for (const [k, v] of Object.entries(rule[2](call.args))) {
    if (typeof v === 'string' && v.trim()) input[k] = v.trim().slice(0, MAX_VALUE);
  }
  return { key: call.key, toolName: rule[1], input };
}

/** 一条命令跑得久时，按 1 / 5 / 15 分钟各提醒一次（每次的 key 不同，所以只会各发一遍）。 */
function waitActivity(call, now, told) {
  const minutes = Math.floor((now - call.at) / 60_000);
  const mark = WAIT_MARKS.filter((m) => m <= minutes).pop();
  if (!mark || told.get(call.key) >= mark) return undefined;
  told.set(call.key, mark);
  const first = String(call.args.command ?? call.args.file_path ?? call.args.path ?? call.args.url ?? call.args.description ?? '');
  return { key: `${call.key}#wait${mark}`, kind: 'wait', text: `${minutes} min: ${call.name} ${cut(first, 30)}`, detail: cut(first, 300) || undefined };
}

/**
 * 解析一份会话日志：全部工具调用、还没批的审批、最后一个 seq、最后一个回合怎么收的，
 * 以及按日志顺序排好的对话事件 `events`（终端用）：user / assistant / call / result / approval / decided / turn-end。
 */
export function parseLog(buffer) {
  const calls = [];
  const byCall = new Map();
  const approvals = new Map();
  const events = [];
  let lastSeq = -1;
  let lastTurnEnd;
  for (const line of buffer.toString('utf8').split('\n')) {
    if (!line) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (Number.isFinite(e.seq) && e.seq > lastSeq) lastSeq = e.seq;
    const d = e.data ?? {};
    switch (e.type) {
      case 'user/message': {
        // 一个回合里会有好几条 user/message：只有 source.kind === 'user' 的是你说的，其余是注入的提醒
        const text = d.source?.kind === 'user' ? textOf(d.content) : undefined;
        if (text) events.push({ seq: e.seq, time: e.time, kind: 'user', text });
        break;
      }
      case 'assistant/message':
        events.push({
          seq: e.seq,
          time: e.time,
          kind: 'assistant',
          id: d.message?.id,
          model: d.message?.source?.model,
          blocks: Array.isArray(d.message?.content) ? d.message.content : [],
        });
        break;
      case 'tool/call': {
        const call = { key: d.callId, name: d.name, args: parseArgs(d.arguments ?? d.argsRaw), at: e.time, seq: e.seq, done: false, error: false };
        if (d.callId) {
          calls.push(call);
          byCall.set(d.callId, call);
          events.push({ seq: e.seq, time: e.time, kind: 'call', call });
        }
        break;
      }
      case 'tool/result': {
        const call = byCall.get(d.toolCallId ?? d.message?.toolCallId ?? d.message?.source?.callId);
        if (call) {
          call.done = true;
          call.error = d.message?.isError === true || (d.error != null && d.error !== false);
          call.output = textOf(d.message?.content ?? d.content);
          call.endedAt = e.time;
          events.push({ seq: e.seq, time: e.time, kind: 'result', call });
        }
        break;
      }
      case 'approval/asked':
        if (d.id) {
          approvals.set(d.id, { toolName: d.toolName, reason: d.reason });
          events.push({ seq: e.seq, time: e.time, kind: 'approval', toolName: d.toolName, reason: d.reason });
        }
        break;
      case 'approval/decided':
        approvals.delete(d.id);
        events.push({ seq: e.seq, time: e.time, kind: 'decided', outcome: d.outcome });
        break;
      case 'turn/start':
        lastTurnEnd = undefined;
        break;
      case 'turn/end': {
        const r = d.reason ?? {};
        lastTurnEnd = r.kind;
        events.push({ seq: e.seq, time: e.time, kind: 'turn-end', reason: r.kind, message: typeof r.message === 'string' ? r.message : typeof r.error === 'string' ? r.error : undefined });
        break;
      }
    }
  }
  return { calls, approvals: [...approvals.values()], events, lastSeq, lastTurnEnd };
}

/** 一条对话事件 → 终端里的行（可能好几行，也可能没有）。 */
export function transcriptLines(ev, { cwd, id, model }) {
  switch (ev.kind) {
    case 'user':
      return userLine({ uuid: `${id}:u${ev.seq}`, at: ev.time, cwd, text: ev.text });
    case 'assistant': {
      const out = [];
      ev.blocks.forEach((b, i) => {
        const text = typeof b?.text === 'string' ? b.text : '';
        if (!text.trim()) return;
        const o = { uuid: `${id}:a${ev.seq}:${i}`, at: ev.time, cwd, messageId: ev.id ?? `${id}:a${ev.seq}`, model: ev.model ?? model };
        out.push(b.type === 'reasoning' ? thinkingLine({ ...o, text }) : b.type === 'text' ? assistantTextLine({ ...o, text }) : undefined);
      });
      return out.filter(Boolean);
    }
    case 'call': {
      const t = terminalTool(ev.call);
      return toolUseLine({ uuid: `${id}:c${ev.seq}`, at: ev.time, cwd, messageId: `${id}:a${ev.seq}`, model, id: ev.call.key, name: t.name, input: t.input });
    }
    case 'result':
      return toolResultLine({ uuid: `${id}:r${ev.seq}`, at: ev.call.endedAt ?? ev.time, cwd, toolUseId: ev.call.key, output: ev.call.output ?? '', isError: ev.call.error });
    case 'approval':
      return systemLine({ uuid: `${id}:s${ev.seq}`, at: ev.time, cwd, level: 'warn', text: `Waiting for approval: ${ev.toolName}${ev.reason ? `: ${ev.reason}` : ''}` });
    case 'decided':
      return systemLine({ uuid: `${id}:s${ev.seq}`, at: ev.time, cwd, text: `Approval ${ev.outcome ?? 'decided'}` });
    case 'turn-end':
      return ev.reason === 'error' ? systemLine({ uuid: `${id}:s${ev.seq}`, at: ev.time, cwd, level: 'error', text: `Turn failed${ev.message ? `: ${ev.message}` : ''}` }) : undefined;
    default:
      return undefined;
  }
}

export function createDshAdapter({ home, tool, toolLabel, now = Date.now, presenceMin = 30, transcript = true }) {
  const pcDir = path.join(home, 'storages', 'session_projcache', 'sessions');
  const sessRoot = path.join(home, 'sessions');
  /** sessionId → 这一轮之前记住的东西 */
  const known = new Map();
  /** sessionId → 会话日志文件（找一次就缓存） */
  const logFiles = new Map();
  const MAX_TOLD_MSGS = 500;

  const available = () => fs.existsSync(pcDir);

  function findLog(id) {
    const cached = logFiles.get(id);
    if (cached && fs.existsSync(cached.path)) return cached;
    let dirs;
    try {
      dirs = fs.readdirSync(sessRoot);
    } catch {
      return undefined;
    }
    for (const d of dirs) {
      const dir = path.join(sessRoot, d, id);
      let names;
      try {
        names = fs.readdirSync(dir);
      } catch {
        continue;
      }
      const best = names
        .map((n) => ({ n, m: LOG_FILE.exec(n) }))
        .filter((x) => x.m)
        .sort((a, b) => Number(b.m[1]) - Number(a.m[1]))[0];
      if (best) {
        const found = { path: path.join(dir, best.n), zstd: !!best.m[2] };
        logFiles.set(id, found);
        return found;
      }
    }
    return undefined;
  }

  function readLog(file) {
    let buf = fs.readFileSync(file.path);
    if (buf.length > MAX_LOG_BYTES) return undefined;
    if (file.zstd) buf = zlib.zstdDecompressSync(buf);
    return parseLog(buf);
  }

  function poll() {
    if (!fs.existsSync(pcDir)) return [];
    const t = now();
    const limit = presenceMin * 60_000;
    let files;
    try {
      files = fs.readdirSync(pcDir);
    } catch {
      return [];
    }

    const snaps = [];
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      const id = f.slice(0, -5);
      const full = path.join(pcDir, f);
      let fs0;
      try {
        fs0 = fs.statSync(full);
      } catch {
        continue;
      }
      if (t - fs0.mtimeMs >= limit) {
        if (known.delete(id)) logFiles.delete(id); // 太久没动静：不再出现在快照里 → 上报器发 end
        continue;
      }
      let r = known.get(id);
      if (!r) {
        r = { id, first: true, cache: undefined, log: undefined, logStat: undefined, lastSeq: -1, told: new Map(), waitTold: new Map(), toldMsgs: new Set() };
        known.set(id, r);
      }

      if (!r.cache || r.cache.mtimeMs !== fs0.mtimeMs || r.cache.size !== fs0.size) {
        r.cache = { mtimeMs: fs0.mtimeMs, size: fs0.size, data: readJson(full) };
      }
      const c = r.cache.data;
      const row = (name) => c?.record?.rows?.[name]?.val;
      const turnOpen = row('turnBoundary')?.openTurnStartSeq != null || row('approvalState')?.turnOpen === true;
      const questions = row('userQuestions')?.questions?.active ?? [];
      if (!turnOpen && !(row('turnBoundary')?.lastTurn > 0)) continue; // 开了但没用过的会话不上桌
      const cwd = toSlash(c?.record?.identity?.cwd || row('workingDirectory')) || `${toSlash(home)}/${toolLabel}`;
      const model = row('modelSelection')?.lastUsed?.model;

      // 会话日志：文件变了才重新解开；回合进行中每 3 秒兜底重读一次（Windows 上 mtime 不总是及时）
      const activities = [];
      const lines = [];
      const file = findLog(id);
      if (file) {
        let ls;
        try {
          ls = fs.statSync(file.path);
        } catch {
          ls = undefined;
        }
        const changed = ls && (!r.log || !r.logStat || r.logStat.size !== ls.size || r.logStat.mtimeMs !== ls.mtimeMs);
        if (ls && (changed || (turnOpen && t - r.log.at > 3_000))) {
          let parsed;
          try {
            parsed = readLog(file);
          } catch {
            parsed = undefined; // 正在写入、解不开：先用上一轮的
          }
          if (parsed) {
            if (!r.first) {
              for (const call of parsed.calls) {
                if (call.seq <= r.lastSeq) continue;
                activities.push(toActivity(call));
                if (!call.done) r.told.set(call.key, call.name);
              }
            }
            if (transcript) {
              // 刚上桌：补最近的一段对话；之后：只写日志里新出现的事件
              const fresh = r.first ? parsed.events.slice(-BACKFILL_EVENTS) : parsed.events.filter((ev) => ev.seq > r.lastSeq);
              for (const ev of fresh) {
                if (ev.kind === 'assistant') {
                  if (ev.id && r.toldMsgs.has(ev.id)) continue; // 同一条消息又写了一遍
                  if (ev.id) {
                    if (r.toldMsgs.size > MAX_TOLD_MSGS) r.toldMsgs.clear();
                    r.toldMsgs.add(ev.id);
                  }
                }
                const line = transcriptLines(ev, { cwd, id, model });
                if (line) lines.push(...(Array.isArray(line) ? line : [line]));
              }
            }
            r.lastSeq = parsed.lastSeq; // 下一次只报这之后的新调用、新对话
            r.log = { ...parsed, at: t };
            r.logStat = { size: ls.size, mtimeMs: ls.mtimeMs };
          }
        }
      }
      r.first = false;
      // 之前报过的调用现在结束了：出错就补一条 ⚠
      for (const call of r.log?.calls ?? []) {
        if (!call.done || !r.told.has(call.key)) continue;
        if (call.error) activities.push({ key: `${call.key}#error`, error: true, text: `${call.name} failed` });
        r.told.delete(call.key);
      }

      const approval = r.log?.approvals[0];
      const pending = r.log && [...r.log.calls].reverse().find((call) => !call.done);
      const state = approval || questions.length ? 'waiting' : turnOpen ? 'working' : 'idle';
      const activity = state === 'working' && pending ? toActivity(pending) : undefined;
      if (pending && state === 'working') {
        const wait = waitActivity(pending, t, r.waitTold);
        if (wait) activities.push(wait);
      }

      snaps.push({
        key: `${tool}:${id}`,
        tool,
        toolLabel,
        session: id,
        cwd,
        title: row('title') || `${toolLabel} session`,
        model,
        state,
        waitingReason: approval
          ? `approve ${approval.toolName}${approval.reason ? `: ${approval.reason}` : ''}`
          : questions.length
            ? 'answer a question'
            : undefined,
        activity,
        activities,
        lastError: state === 'idle' && r.log?.lastTurnEnd === 'error' ? 'turn failed' : undefined,
        usage: dshTokens(c?.record?.rows?.tokenUsage?.val?.totals),
        transcript: lines,
      });
    }
    return snaps;
  }

  return { name: tool, available, poll };
}
