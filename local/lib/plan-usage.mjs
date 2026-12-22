// ZCode 账户额度：从 ZCode 自己的日志里读，不碰它的凭据。
//
// ZCode 桌面端差不多每分钟查一次「官方 MCP 额度」（zcode.z.ai/api/v1/mcp/usage），并把响应原样记进
// ~/.zcode/v2/logs/<日期>.log，形如
//   [2026-12-22 23:33:58.491] [info] … 官方 MCP 额度响应 {"durationMs":…,"status":200,"url":"…",
//     "body":"{\"code\":0,\"data\":{\"server_time\":…,\"next_refresh_at\":1797955200,\"level\":\"max\",
//     \"total_usage\":{\"used\":0,\"limit\":1000,\"remaining\":1000}}}",…}
// 这是官方 MCP 工具的每日额度（本地零点刷新），不是模型的套餐额度：模型那边的 5 小时 / 每周窗口 ZCode 没有写进
// 日志，只能带着登录令牌去问接口——这里不做（上报器不读、不解密任何 Agent 的凭据）。
import fs from 'node:fs';
import path from 'node:path';

const MARK = '额度响应';
/** 日志行开头的时间：[2026-12-22 23:33:58.491]（本机时间）。 */
const STAMP = /^\[(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?\]/;
const MAX_LINE = 64 * 1024;
/** 只读每个日志文件的尾部这么多字节（一天十几 MB，最新的一条一定在最后）。 */
const TAIL_BYTES = 2 * 1024 * 1024;

/**
 * 最近一条额度响应 → 办公室顶部那张卡的格式：{ windows: [{ windowMinutes, usedPercent, resetsAt, label }],
 * fetchedAt }。没有可用的（ZCode 没记过、格式变了）返回 undefined。`fetchedAt` 是 ZCode 查的那一刻，不是现在：
 * 数字有多新，卡片上就显示多新。`readFile(file, bytes)` 读文件尾部（测试里换成假的）。
 */
export function readZCodePlanUsage({ home, now = Date.now, readFile = readTail } = {}) {
  for (const day of lastDays(now(), 2)) {
    const text = readFile(path.join(home, '.zcode', 'v2', 'logs', `${day}.log`), TAIL_BYTES);
    if (!text) continue;
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].length > MAX_LINE || !lines[i].includes(MARK)) continue;
      const parsed = parseQuotaLine(lines[i]);
      if (parsed) return parsed;
    }
  }
  return undefined;
}

/** 解析一行「额度响应」日志；不是这一种行、或者数字不对，返回 undefined。 */
export function parseQuotaLine(line) {
  if (typeof line !== 'string' || !line.includes(MARK)) return undefined;
  const at = STAMP.exec(line);
  const start = line.indexOf('{');
  if (!at || start < 0) return undefined;
  let outer;
  try {
    outer = JSON.parse(line.slice(start));
  } catch {
    return undefined;
  }
  if (outer?.status !== undefined && outer.status !== 200) return undefined;
  const body = bodyOf(outer);
  if (!body || (body.code !== undefined && body.code !== 0)) return undefined;
  const data = body.data;
  const limit = Number(data?.total_usage?.limit);
  const used = Number(data?.total_usage?.used);
  if (!(limit > 0) || !Number.isFinite(used) || used < 0) return undefined;
  const window = { windowMinutes: 24 * 60, usedPercent: Math.round((Math.min(used, limit) / limit) * 1000) / 10, label: 'MCP' };
  const resets = Number(data?.next_refresh_at);
  if (resets > 0) window.resetsAt = resets < 1e12 ? Math.round(resets * 1000) : Math.round(resets);
  return { fetchedAt: stampToMs(at), windows: [window] };
}

function bodyOf(outer) {
  const body = outer?.body ?? outer?.payload;
  if (typeof body !== 'string') return body;
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

/** 日志里的时间戳（STAMP 的匹配结果）→ epoch ms。 */
export function stampToMs(at) {
  const ms = Math.round(Number(`0.${at[7] ?? '0'}`) * 1000);
  return new Date(+at[1], +at[2] - 1, +at[3], +at[4], +at[5], +at[6], ms).getTime();
}

/** 往前数 n 天的日期（今天在前），格式和日志文件名一样。 */
export function lastDays(t, n) {
  const out = [];
  const d = new Date(t);
  for (let i = 0; i < n; i++) {
    out.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);
    d.setDate(d.getDate() - 1);
  }
  return out;
}

/** 文件最后 `bytes` 字节的文本；文件不存在或读不了返回 undefined。 */
function readTail(file, bytes) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size, bytes));
    if (buf.length) fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    return buf.toString('utf8');
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
