// 和本机的 dsh 说它的 RPC（把一条消息送进某个会话）。只读 dsh 自己记下的启动地址和令牌，不改它的任何文件。
//
//   dsh 每次启动都在 ~/.dsh/keeper/dsh-url.txt 记一行「本机：http://127.0.0.1:<端口>/?token=<令牌>」；
//   带着这个令牌访问一次首页换一枚会话 cookie，之后往 /api/<namespace>/<method> 发
//   {"type":"client-request","rpcId","method":"<namespace>/<method>","payload":{"args"}}（它的 API Gateway：payload 只有一个 args 对象，字段要和描述符完全一致）。
//   送消息是 session/prompt，args = { request: { requestId, sessionId, mode: 'queue' | 'steer', content: [{type:'text', text}], clientTimeZone } }。
import fs from 'node:fs';
import path from 'node:path';

const TIMEOUT_MS = 5_000;

/** 从 dsh-url.txt 里取本机那一行的地址和令牌。没有（dsh 没在跑，或还没写过）返回 undefined。 */
export function readDshUrl(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  for (const line of text.split('\n')) {
    const m = /(?:本机|local)\s*[:：]\s*(https?:\/\/[^\s?/]+(?:\/[^\s?/]*)*?)\/?\?token=([^\s&]+)/i.exec(line);
    if (m) return { origin: m[1], token: m[2] };
  }
  return undefined;
}

/**
 * 和本机 dsh 说话。`call(method, args)` 返回它的结果；对方拒绝或没回应时抛错（消息里不带令牌）。
 * cookie 现取现用：dsh 重启会换令牌，每次都重新读文件，所以不会拿着旧的。
 */
export function createDshRpc({ home, fetchImpl = fetch, now = Date.now, timeoutMs = TIMEOUT_MS }) {
  const file = path.join(home, '.dsh', 'keeper', 'dsh-url.txt');
  let cookie; // { value, at, origin }
  const COOKIE_MS = 10 * 60_000;

  async function session() {
    const url = readDshUrl(file);
    if (!url) throw new Error('dsh is not running (no local address in ~/.dsh/keeper/dsh-url.txt)');
    if (cookie && cookie.origin === url.origin && now() - cookie.at < COOKIE_MS) return { ...url, cookie: cookie.value };
    const res = await fetchImpl(`${url.origin}/?token=${encodeURIComponent(url.token)}`, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    const set = res.headers.getSetCookie?.() ?? [];
    const value = set.map((c) => c.split(';')[0]).join('; ');
    if (!value) throw new Error(`dsh did not start a session (HTTP ${res.status})`);
    cookie = { value, at: now(), origin: url.origin };
    return { ...url, cookie: value };
  }

  const send = (s, method, args) =>
    fetchImpl(`${s.origin}/api/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: s.cookie },
      body: JSON.stringify({ type: 'client-request', rpcId: `office-${now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, method, payload: { args } }),
      signal: AbortSignal.timeout(timeoutMs),
    });

  async function call(method, args = {}) {
    let res = await send(await session(), method, args);
    // cookie 过期了（dsh 重启过，令牌换了）：重新换一枚再试一次
    if (res.status === 401 || res.status === 403) {
      cookie = undefined;
      res = await send(await session(), method, args);
    }
    const text = await res.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    if (!res.ok) throw new Error(`dsh refused ${method} (HTTP ${res.status})`);
    const payload = body?.payload ?? body;
    if (payload?.ok === false || body?.type === 'client-error') throw new Error(`dsh refused ${method}: ${describe(payload?.error ?? body?.error)}`);
    return payload?.result ?? payload?.value ?? payload;
  }

  return {
    /** 原样调用（核对信封用）。 */
    call,
    /** 这台设备上的 dsh 会话：[{ id, running, cwd }]（只用来核对 id 对不对得上）。 */
    async list() {
      const r = await call('session/list', { _request: {} });
      return (r?.items ?? []).map((x) => ({ id: String(x.sessionId), running: !!x.running, cwd: x.cwd ? String(x.cwd) : '' }));
    },
    /**
     * 把一段文字送进会话。mode 'queue'（默认）：排进会话的收件箱，空闲就马上开始，忙就等这一轮结束；
     * 'steer'：打断当前这一轮。requestId 用办公室里的消息 id，dsh 那边好对账。成功返回 true。
     */
    async prompt(sessionId, text, { requestId, mode = 'queue' } = {}) {
      await call('session/prompt', {
        request: { requestId: requestId ?? `office-${now().toString(36)}`, sessionId, mode, content: [{ type: 'text', text }], clientTimeZone: timeZone() },
      });
      return true;
    },
  };
}

function timeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

/** 错误对象里能给人看的那一句（code / message），不带可能夹带的请求内容。 */
function describe(err) {
  if (!err) return 'unknown reason';
  if (typeof err === 'string') return err;
  return [err.code, err.message ?? err.msg].filter(Boolean).join(': ') || JSON.stringify(err).slice(0, 200);
}
