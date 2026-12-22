// ZCode 适配器：只读轮询 ZCode 桌面版的两个 SQLite 库，把每个在线会话压成一份快照。
// 快照里有两样东西：
//   - 状态（在线、回合开合、当前工具、等批准）→ 上报器翻成 Habblaud 的事件，决定小人做什么；
//   - transcript：这一轮新增的对话行（Claude Code 的 JSONL 格式，见 lib/transcript.mjs）→ 上报器传给 Habblaud 的终端。
// 库以 readOnly 打开；只取对话文字、工具入参和截短后的输出，不碰任何凭据文件。
//
// 用到的信号（2026-12 在 ZCode 桌面版上核实）：
//   ~/.zcode/cli/db/db.sqlite
//     session_runtime_presence  会话 → 持有它的进程号。进程退出后行不会被删，所以要自己验活。
//     message                    一条消息。最后一条是 assistant 且没有 time.completed = 回合进行中。
//     part (data.type)           消息里的一段：text / reasoning / tool（state.status：pending = 等你批准，
//                               running / completed / error）/ step-start / step-finish。行会原地更新（文字边生成边写）。
//     session                    标题、工作目录、parent_id（子 Agent 的会话不算在线会话）。
//   ~/.zcode/v2/tasks-index.sqlite
//     tasks, projects            任务标题、模型、所属项目（决定它坐哪间房）。
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assistantTextLine, thinkingLine, toolResultLine, toolUseLine, userLine } from '../lib/transcript.mjs';
import { zcodeTokens } from '../lib/usage.mjs';

/** 一条命令跑了多久之后提示一次（分钟） */
const WAIT_MARKS = [1, 5, 15];
/** 小人气泡里会带的入参字段（截得很短，只说明「在操作什么」）。 */
const INPUT_KEYS = ['file_path', 'path', 'command', 'description', 'pattern', 'query', 'url'];
const INPUT_SHORT = 200;
/** 从库里一次最多读多少字符：工具入参整段、一段文字、一段工具输出（再长的终端里也用不上）。 */
const INPUT_JSON_MAX = 20_000;
const TEXT_READ_MAX = 21_000;
const OUTPUT_READ_MAX = 5_000;
/** 一段文字连续几轮不再变化就算写完（每秒一轮）。 */
const SETTLE_TICKS = 2;
/** 会话刚上桌时，往终端里补多少段最近的对话。 */
const BACKFILL_PARTS = 60;

const PARTS = `
  json_extract(data, '$.type') AS ptype,
  json_extract(data, '$.tool') AS tool,
  json_extract(data, '$.callID') AS call_id,
  json_extract(data, '$.state.status') AS status,
  json_extract(data, '$.state.time.start') AS started_at,
  json_extract(data, '$.state.time.end') AS ended_at,
  substr(json_extract(data, '$.state.input.file_path'), 1, ${INPUT_JSON_MAX}) AS file_path,
  substr(json_extract(data, '$.state.input.path'), 1, ${INPUT_JSON_MAX}) AS path,
  substr(json_extract(data, '$.state.input.command'), 1, ${INPUT_JSON_MAX}) AS command,
  substr(json_extract(data, '$.state.input.description'), 1, ${INPUT_JSON_MAX}) AS description,
  substr(json_extract(data, '$.state.input.pattern'), 1, ${INPUT_JSON_MAX}) AS pattern,
  substr(json_extract(data, '$.state.input.query'), 1, ${INPUT_JSON_MAX}) AS query,
  substr(json_extract(data, '$.state.input.url'), 1, ${INPUT_JSON_MAX}) AS url,
  substr(json_extract(data, '$.state.input'), 1, ${INPUT_JSON_MAX}) AS input_json`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SCRATCH = /[\\/]\.zcode[\\/]workspace[\\/]([^\\/]+)$/;

const cut = (s, n) => {
  const t = String(s ?? '').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const toSlash = (p) => String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '');

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/**
 * 会话坐哪间房。Habblaud 按路径最后一段给房间起名，而 ZCode 的工作区目录是一串 uuid：
 * 真实项目目录照常用；挂在 .zcode/workspace 下的，有项目名就用项目名，没有就统一进 Scratch。
 */
export function roomPath({ home, rootPath, directory, projectName }) {
  const real = rootPath || directory;
  if (!real) return `${toSlash(home)}/ZCode`;
  const scratch = SCRATCH.exec(real);
  if (!scratch) return toSlash(real);
  if (UUID.test(scratch[1]) && projectName) {
    const name = projectName.replace(/[\\/:*?"<>|]/g, '').trim();
    if (name) return `${toSlash(home)}/ZCode/${name}`;
  }
  return `${toSlash(home)}/ZCode/Scratch`;
}

/** 气泡用的入参：只留几个短字段。 */
function shortInput(row) {
  const input = {};
  for (const k of INPUT_KEYS) {
    const v = row[k];
    if (typeof v === 'string' && v.trim()) input[k] = v.trim().slice(0, INPUT_SHORT);
  }
  return input;
}

/** 终端用的入参：整段（超长被截断、解析不了时退回那几个短字段）。 */
function fullInput(row) {
  if (typeof row.input_json === 'string') {
    try {
      const v = JSON.parse(row.input_json);
      if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    } catch {
      // 截断了：用短字段
    }
  }
  return shortInput(row);
}

function toActivity(row) {
  return { key: row.call_id || `row${row.rowid}`, toolName: row.tool, input: shortInput(row) };
}

const label = (row) => row.description || row.file_path || row.path || cut(row.command, 60) || row.tool;
/** 举手的原因：`approve Bash: npm test`；没有可显示的说明时就只写工具名。 */
function waitingReason(row) {
  const detail = label(row);
  return `approve ${row.tool}${detail && detail !== row.tool ? `: ${detail}` : ''}`;
}

/** 一条命令跑得久时，按 1 / 5 / 15 分钟各提醒一次（每次的 key 不同，所以只会各发一遍）。 */
function waitActivity(row, now, told) {
  if (!row.started_at) return undefined;
  const minutes = Math.floor((now - row.started_at) / 60_000);
  const mark = WAIT_MARKS.filter((m) => m <= minutes).pop();
  if (!mark || told.get(row.call_id) >= mark) return undefined;
  told.set(row.call_id, mark);
  return { key: `${row.call_id}#wait${mark}`, kind: 'wait', text: `${minutes} min: ${cut(label(row), 36)}`, detail: row.command ? cut(row.command, 300) : undefined };
}

export function createZCodeAdapter({ home, now = Date.now, transcript = true }) {
  const cliPath = path.join(home, '.zcode', 'cli', 'db', 'db.sqlite');
  const indexPath = path.join(home, '.zcode', 'v2', 'tasks-index.sqlite');
  /** 刚才还在跑的工具行：rowid → 它属于谁。结束时把结果补进终端、把报错补成一条 ⚠。 */
  const inflight = new Map();
  /** 等批准的工具行：rowid → 行。批下来（或被拒）之后才写进终端。 */
  const held = new Map();
  /** 还在写的文字段：partId → 记下的最后一次更新时间。 */
  const pending = new Map();
  const waitTold = new Map();
  /** 消息的角色和模型，按 id 缓存。 */
  const messages = new Map();
  /** 会话的工作目录（终端里工具的相对路径按它算）。 */
  const dirs = new Map();
  /** 上过桌的会话：刚上桌那一次会往终端里补一段最近的对话。 */
  const seated = new Set();
  let cli;
  let idx;
  let st;
  let cursor = 0;

  const available = () => fs.existsSync(cliPath) && fs.existsSync(indexPath);

  function open() {
    cli = new DatabaseSync(cliPath, { readOnly: true });
    idx = new DatabaseSync(indexPath, { readOnly: true });
    cli.exec('PRAGMA busy_timeout = 500');
    idx.exec('PRAGMA busy_timeout = 500');
    st = {
      presence: cli.prepare('select session_id, process_id from session_runtime_presence'),
      tasks: idx.prepare('select task_id, title, model, project_id, root_path from tasks where deleted = 0'),
      projects: idx.prepare('select project_id, name from projects where deleted = 0'),
      newParts: cli.prepare(`select rowid, id, session_id, message_id, time_created, time_updated, ${PARTS} from part where rowid > ? order by rowid`),
      partDone: cli.prepare(`select id, json_extract(data, '$.callID') as call_id, json_extract(data, '$.state.status') as status, json_extract(data, '$.state.time.end') as ended_at, substr(json_extract(data, '$.state.output'), 1, ${OUTPUT_READ_MAX}) as output from part where rowid = ?`),
      partProbe: cli.prepare("select time_updated, length(json_extract(data, '$.text')) as len from part where rowid = ?"),
      partText: cli.prepare(`select substr(json_extract(data, '$.text'), 1, ${TEXT_READ_MAX}) as text from part where rowid = ?`),
      messageOf: cli.prepare(`select json_extract(data, '$.role') as role, json_extract(data, '$.modelId') as model, json_extract(data, '$.metadata.visibility') as visibility from message where id = ?`),
      lastMessage: cli.prepare(`select id, json_extract(data, '$.role') as role, json_extract(data, '$.time.completed') as completed from message where session_id = ? order by sequence desc limit 1`),
      session: cli.prepare('select title, directory, parent_id from session where id = ?'),
      messageTools: cli.prepare(`select rowid, ${PARTS} from part where message_id = ? and json_extract(data, '$.type') = 'tool' order by rowid desc limit 8`),
      recentParts: cli.prepare(`select rowid, id, message_id, time_created, time_updated, ${PARTS}, substr(json_extract(data, '$.text'), 1, ${TEXT_READ_MAX}) as text, substr(json_extract(data, '$.state.output'), 1, ${OUTPUT_READ_MAX}) as output from part where session_id = ? and json_extract(data, '$.type') in ('text', 'reasoning', 'tool') order by rowid desc limit ?`),
    };
    // 用量（这个会话累计的 token）。老版本的 ZCode 没有这张表：那就没有用量可报
    try {
      st.usage = cli.prepare('select sum(input_tokens) as input, sum(output_tokens) as output from model_usage where session_id = ?');
    } catch {
      st.usage = null;
    }
    cursor = cli.prepare('select max(rowid) as m from part').get().m ?? 0;
  }

  function close() {
    for (const db of [cli, idx]) {
      try {
        db?.close();
      } catch {
        // 库可能已经被换掉，忽略
      }
    }
    cli = idx = st = undefined;
    inflight.clear();
    held.clear();
    pending.clear();
  }

  function messageOf(id) {
    let m = messages.get(id);
    if (!m) {
      const r = st.messageOf.get(id);
      m = { role: r?.role, model: r?.model, hidden: r?.visibility === 'model-only' };
      if (messages.size > 2_000) messages.clear();
      messages.set(id, m);
    }
    return m;
  }

  /**
   * 一段已经写完的对话 → 终端里的行。每行带着它发生的时间：同一轮里补出来的几行按时间排，
   * 这样「模型说的话 → 调用 → 结果」的次序和实际发生的一致。
   */
  function linesFor(row, cwd, out) {
    const m = messageOf(row.message_id);
    const at = row.time_updated ?? row.time_created;
    const o = { uuid: row.id ?? `p${row.rowid}`, at, cwd, messageId: row.message_id, model: m.model };
    const callId = row.call_id ?? o.uuid;
    if (row.ptype === 'tool') {
      out.push({ at: row.started_at ?? row.time_created ?? at, line: toolUseLine({ ...o, id: callId, name: row.tool, input: fullInput(row) }) });
      if ((row.status === 'completed' || row.status === 'error') && row.output != null) {
        out.push({ at: row.ended_at ?? at, line: toolResultLine({ uuid: `${o.uuid}:r`, at: row.ended_at ?? at, cwd, toolUseId: callId, output: row.output, isError: row.status === 'error' }) });
      }
      return;
    }
    if (m.hidden || typeof row.text !== 'string' || !row.text.trim()) return;
    const first = row.time_created ?? at;
    if (row.ptype === 'reasoning') out.push({ at: first, line: thinkingLine({ ...o, uuid: `${o.uuid}:k`, text: row.text }) });
    else if (m.role === 'user') out.push({ at: first, line: userLine({ uuid: `${o.uuid}:u`, at, cwd, text: row.text }) });
    else out.push({ at: first, line: assistantTextLine({ ...o, uuid: `${o.uuid}:t`, text: row.text }) });
  }

  const byTime = (list) => list.sort((a, b) => (a.at ?? 0) - (b.at ?? 0)).map((x) => x.line);

  function read() {
    const t = now();
    const present = new Set();
    for (const r of st.presence.all()) {
      if (!present.has(r.session_id) && pidAlive(r.process_id)) present.add(r.session_id);
    }
    const tasks = new Map(st.tasks.all().map((row) => [row.task_id, row]));
    const projects = new Map(st.projects.all().map((row) => [row.project_id, row.name]));

    // 1) 每个在线会话这一轮的状态
    const info = new Map();
    const ended = new Set(); // 已经收尾的 assistant 消息：它里面还在写的文字段可以定稿了
    const openMsg = new Set(); // 回合还没结束的消息
    for (const id of present) {
      const m = st.lastMessage.get(id);
      const sess = m && st.session.get(id);
      if (!m || !sess || sess.parent_id) continue; // 空会话和子 Agent 会话不上桌
      dirs.set(id, sess.directory);
      const tools = st.messageTools.all(m.id);
      const waitingOn = tools.find((row) => row.status === 'pending');
      const asking = tools.find((row) => row.status === 'running' && row.tool === 'AskUserQuestion');
      const running = tools.find((row) => row.status === 'running');
      const turnOpen = m.role === 'assistant' && m.completed == null;
      if (turnOpen) openMsg.add(m.id);
      else ended.add(m.id);
      const task = tasks.get(id);
      info.set(id, {
        m,
        task,
        running,
        state: waitingOn || asking ? 'waiting' : turnOpen ? 'working' : 'idle',
        waitingReason: asking ? 'answer a question' : waitingOn ? waitingReason(waitingOn) : undefined,
        lastError: !turnOpen && tools[0]?.status === 'error' ? `${tools[0].tool} failed` : undefined,
        cwd: roomPath({ home, rootPath: task?.root_path, directory: sess.directory, projectName: task ? projects.get(task.project_id) : undefined }),
      });
    }
    const cwdOf = (id) => toSlash(dirs.get(id));

    // 2) 这一轮新增的对话行（rowid 游标只读新行，不做全表扫描）
    const fresh = new Map(); // sessionId → 新的活动
    const lines = new Map(); // sessionId → 新的对话行（{ at, line }）
    const sink = (map, id) => {
      let list = map.get(id);
      if (!list) map.set(id, (list = []));
      return list;
    };
    /** 一次开始跑的调用：记进 inflight（结束时补结果），终端里写一行调用。 */
    const beginCall = (r, at) => {
      inflight.set(r.rowid, { sessionId: r.session_id, cwd: cwdOf(r.session_id), uuid: r.id ?? `p${r.rowid}`, callId: r.call_id });
      sink(fresh, r.session_id).push(toActivity(r));
      if (!transcript) return;
      sink(lines, r.session_id).push({ at, line: toolUseLine({ uuid: r.id ?? `p${r.rowid}`, at, cwd: cwdOf(r.session_id), messageId: r.message_id, model: messageOf(r.message_id).model, id: r.call_id ?? r.id, name: r.tool, input: fullInput(r) }) });
    };
    for (const r of st.newParts.all(cursor)) {
      cursor = r.rowid;
      if (!present.has(r.session_id)) continue;
      if (r.ptype === 'text' || r.ptype === 'reasoning') {
        if (transcript) pending.set(r.id, { rowid: r.rowid, sessionId: r.session_id, messageId: r.message_id, ptype: r.ptype, created: r.time_created, updated: r.time_updated, still: 0 });
        continue;
      }
      if (r.ptype !== 'tool' || !r.tool) continue;
      if (r.status === 'pending') {
        held.set(r.rowid, r); // 等批准：批下来再写
        continue;
      }
      if (r.status === 'running') {
        beginCall(r, r.started_at ?? r.time_created);
      } else {
        // 两次轮询之间就跑完的调用：结果已经在这行里
        const out = sink(fresh, r.session_id);
        out.push(toActivity(r));
        if (r.status === 'error') out.push({ key: `${r.call_id ?? r.rowid}#error`, error: true, text: `${r.tool} failed` });
        if (transcript) linesFor({ ...r, output: st.partDone.get(r.rowid)?.output }, cwdOf(r.session_id), sink(lines, r.session_id));
      }
    }
    // 等批准的调用有结果了：批下来 → 开始跑；被拒或直接结束 → 调用和结果一起写
    for (const [rowid, r] of held) {
      const cur = st.partDone.get(rowid);
      if (!cur) {
        held.delete(rowid); // 行已经没了
        continue;
      }
      if (cur.status === 'pending') continue;
      held.delete(rowid);
      if (!present.has(r.session_id)) continue;
      if (cur.status === 'running') beginCall(r, r.started_at ?? r.time_created);
      else if (transcript) linesFor({ ...r, ...cur }, cwdOf(r.session_id), sink(lines, r.session_id));
    }
    // 上一轮还在跑的调用：现在结束了就把结果写进终端，出错再补一条 ⚠
    for (const [rowid, rec] of inflight) {
      const row = st.partDone.get(rowid);
      if (!row) {
        inflight.delete(rowid); // 行已经没了
        continue;
      }
      if (row.status === 'running') continue;
      inflight.delete(rowid);
      if (!present.has(rec.sessionId)) continue;
      if (row.status === 'error') sink(fresh, rec.sessionId).push({ key: `${rowid}#error`, error: true, text: 'tool call failed' });
      if (transcript && row.output != null) {
        const at = row.ended_at ?? t;
        sink(lines, rec.sessionId).push({ at, line: toolResultLine({ uuid: `${rec.uuid}:r`, at, cwd: rec.cwd, toolUseId: rec.callId, output: row.output, isError: row.status === 'error' }) });
      }
    }
    // 还在写的文字段：连续几轮不变，或者它所属的消息已经收尾，就定稿
    for (const [partId, p] of pending) {
      if (!present.has(p.sessionId)) {
        pending.delete(partId);
        continue;
      }
      const row = st.partProbe.get(p.rowid);
      if (!row) {
        pending.delete(partId);
        continue;
      }
      if (row.time_updated === p.updated) p.still++;
      else {
        p.updated = row.time_updated;
        p.still = 0;
      }
      const done = messageOf(p.messageId).role === 'user' || ended.has(p.messageId);
      if (!done && p.still < SETTLE_TICKS) continue;
      pending.delete(partId);
      const text = st.partText.get(p.rowid)?.text;
      if (!transcript || typeof text !== 'string') continue;
      const m = messageOf(p.messageId);
      if (m.hidden || !text.trim()) continue;
      const o = { uuid: partId, at: p.updated, cwd: cwdOf(p.sessionId), messageId: p.messageId, model: m.model };
      const first = p.created ?? p.updated;
      sink(lines, p.sessionId).push({
        at: first,
        line:
          p.ptype === 'reasoning'
            ? thinkingLine({ ...o, uuid: `${partId}:k`, text })
            : m.role === 'user'
              ? userLine({ uuid: `${partId}:u`, at: p.updated, cwd: o.cwd, text })
              : assistantTextLine({ ...o, uuid: `${partId}:t`, text }),
      });
    }

    // 3) 拼快照
    const runningKeys = new Set();
    const snaps = [];
    for (const [id, s] of info) {
      const activities = fresh.get(id) ?? [];
      if (s.running) {
        runningKeys.add(s.running.call_id);
        const wait = waitActivity(s.running, t, waitTold);
        if (wait) activities.push(wait);
      }
      const out = [];
      if (transcript && !seated.has(id)) {
        seated.add(id);
        // 刚上桌：把最近的对话补进终端（库里是新的在前，倒回来按时间顺序写）。
        // 还没完的那几段（正在跑的调用、等你批准的调用、写到一半的话）不直接写，而是挂起来跟着走：
        // 游标只看新行，旧行后来的更新（结果、后半截）不会再经过它。
        const cwd = cwdOf(id);
        const back = [];
        for (const row of st.recentParts.all(id, BACKFILL_PARTS).reverse()) {
          if (!openMsg.has(row.message_id)) {
            linesFor(row, cwd, back);
            continue;
          }
          if (row.ptype === 'tool') {
            if (row.status === 'running') {
              inflight.set(row.rowid, { sessionId: id, cwd, uuid: row.id ?? `p${row.rowid}`, callId: row.call_id });
              linesFor(row, cwd, back);
            } else if (row.status === 'pending') held.set(row.rowid, row);
            else linesFor(row, cwd, back);
          } else if (row.ptype === 'text' || row.ptype === 'reasoning') {
            pending.set(row.id, { rowid: row.rowid, sessionId: id, messageId: row.message_id, ptype: row.ptype, created: row.time_created, updated: row.time_updated, still: 0 });
          }
        }
        out.push(...byTime(back));
      }
      out.push(...byTime(lines.get(id) ?? []));
      snaps.push({
        key: `zcode:${id}`,
        tool: 'zcode',
        toolLabel: 'ZCode',
        session: id,
        cwd: s.cwd,
        title: s.task?.title || 'ZCode session',
        model: s.task?.model?.split('/').pop(),
        state: s.state,
        waitingReason: s.waitingReason,
        activity: s.running ? toActivity(s.running) : undefined,
        activities,
        lastError: s.lastError,
        usage: st.usage ? zcodeTokens(st.usage.get(id)) : undefined,
        transcript: out,
      });
    }
    for (const callId of waitTold.keys()) if (!runningKeys.has(callId)) waitTold.delete(callId);
    return snaps;
  }

  return {
    name: 'zcode',
    available,
    /** 放开数据库连接（退出时用）。 */
    close,
    /** 返回在线会话的快照；读不了（库被换掉、被锁）就抛错，由上报器记一笔后下一轮再试。 */
    poll() {
      if (!cli) open();
      try {
        return read();
      } catch (e) {
        close();
        throw e;
      }
    },
  };
}
