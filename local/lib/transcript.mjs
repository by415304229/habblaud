// 把 ZCode / dsh 的对话写成 Habblaud 终端能直接读的格式：Claude Code 的 transcript JSONL。
// Habblaud 的终端解析器（server/sources/terminal.ts）认的就是这个格式，所以这边只管「翻」，不用动解析器。
// 每行一个 JSON：
//   user       用户说的话，或一条工具结果（content 是 tool_result 块）
//   assistant  助手的一段话 / 一段思考 / 一次工具调用（一行只放一个块）
//   system     提示性的条目（等你批准、回合失败……）
// 长度上限和解析器那边对齐：超出的部分它也会截，这边先截是为了少读少传。

const TEXT_MAX = 20_000;
const THINKING_MAX = 8_000;
const INPUT_VALUE_MAX = 4_000;
const RESULT_MAX = 4_000;
const RESULT_MAX_LINES = 120;
const SYSTEM_MAX = 400;

const cut = (s, max) => {
  const t = String(s ?? '');
  return t.length > max ? `${t.slice(0, max)}\n…[truncated ${t.length - max} chars]` : t;
};

/** 工具输出：先按行数截，再按字符截。 */
export function clipResult(text) {
  const lines = String(text ?? '').split('\n');
  const kept = lines.length > RESULT_MAX_LINES ? `${lines.slice(0, RESULT_MAX_LINES).join('\n')}\n…[+${lines.length - RESULT_MAX_LINES} lines]` : lines.join('\n');
  return cut(kept, RESULT_MAX);
}

/** 工具入参：每个字符串值截到 INPUT_VALUE_MAX（Write/Edit 的正文、超长命令），其余原样。 */
export function clipInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const out = {};
  for (const [k, v] of Object.entries(input)) out[k] = typeof v === 'string' ? cut(v, INPUT_VALUE_MAX) : v;
  return out;
}

const iso = (ms) => new Date(Number.isFinite(ms) ? ms : Date.now()).toISOString();

function user(uuid, at, cwd, content) {
  return JSON.stringify({ type: 'user', uuid, timestamp: iso(at), cwd, message: { role: 'user', content } });
}

/** 助手的一条消息可能拆成多行（一段话、一段思考、一次调用各一行），靠同一个 message.id 归到一起。 */
function assistant(o, block) {
  return JSON.stringify({ type: 'assistant', uuid: o.uuid, timestamp: iso(o.at), cwd: o.cwd, message: { id: o.messageId, model: o.model, role: 'assistant', content: [block] } });
}

export const userLine = ({ uuid, at, cwd, text }) => user(uuid, at, cwd, cut(text, TEXT_MAX));

export const assistantTextLine = (o) => assistant(o, { type: 'text', text: cut(o.text, TEXT_MAX) });

export const thinkingLine = (o) => assistant(o, { type: 'thinking', thinking: cut(o.text, THINKING_MAX) });

export const toolUseLine = (o) => assistant(o, { type: 'tool_use', id: o.id, name: o.name, input: clipInput(o.input) });

export function toolResultLine({ uuid, at, cwd, toolUseId, output, isError }) {
  const block = { type: 'tool_result', tool_use_id: toolUseId, content: clipResult(output) };
  if (isError) block.is_error = true;
  return user(uuid, at, cwd, [block]);
}

/** 提示性的条目。level：info / warn / error（解析器那边的 warn 写作 "warning"）。 */
export function systemLine({ uuid, at, cwd, text, level = 'info' }) {
  const l = level === 'warn' ? 'warning' : level === 'error' ? 'error' : 'info';
  return JSON.stringify({ type: 'system', uuid, timestamp: iso(at), cwd, subtype: 'informational', content: cut(text, SYSTEM_MAX), level: l });
}
