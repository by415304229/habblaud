// 和办公室服务器说话的那一小部分：取消息、确认送达、报额度。给 ZCode 的转交器（local/bridge.mjs）和钩子
// （local/hooks/zcode.mjs）用——它们是另外的进程，拿不到上报器里的连接，但读同一份配置。
// 配置和上报器一样：环境变量 OFFICE_URL / OFFICE_TOKEN，或者 ~/.office-reporter.env（--install 写的那份）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseEnvFile } from './autostart.mjs';

const TIMEOUT_MS = 8_000;

/** 办公室在哪、密钥是什么。没配过（这台设备只跑本地办公室）返回 undefined。 */
export function loadOfficeConfig({ home = os.homedir(), env = process.env, configFile } = {}) {
  let fromFile = {};
  try {
    fromFile = parseEnvFile(fs.readFileSync(configFile ?? path.join(home, '.office-reporter.env'), 'utf8'));
  } catch {
    // 还没有配置文件
  }
  const url = (env.OFFICE_URL || fromFile.OFFICE_URL || '').trim().replace(/\/+$/, '');
  if (!url) return undefined;
  return { url, token: (env.OFFICE_TOKEN || fromFile.OFFICE_TOKEN || '').trim() };
}

/** 只认 https（或本机回环）：密钥不走明文上网。 */
export function isSafeUrl(url) {
  return /^https:\/\//i.test(url) || /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?($|\/)/i.test(url);
}

/**
 * 三个接口（都要密钥；服务器那边只认带密钥、从同一台机器来的请求）：
 *   inbox(tool, sessions, fetch)  报到（这台设备还看着这些会话）并取走给它们的消息：[{ id, session, text }]
 *   ack(tool, session, results)   确认送达：results = [{ id, ok, error? }]
 *   usage(tool, windows, at)      账户额度（办公室顶部那张卡）
 * 对方不收或没回应就抛错，错误里不带密钥。
 */
export function createOfficeClient({ url, token, fetchImpl = fetch, timeoutMs = TIMEOUT_MS }) {
  const headers = { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) };
  if (!isSafeUrl(url)) throw new Error(`the office address must be https (or localhost): ${new URL(url).host}`);

  async function post(pathname, body) {
    let res;
    try {
      res = await fetchImpl(`${url}${pathname}`, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      throw new Error(`office not reachable (${e.cause?.code ?? e.name})`);
    }
    if (!res.ok) throw new Error(`office refused ${pathname} (HTTP ${res.status})`);
    return res.json();
  }

  return {
    url: new URL(url).host,
    async inbox(tool, sessions, fetch = true) {
      if (!sessions.length) return [];
      const r = await post('/api/external/inbox', { tool, sessions, fetch });
      return Array.isArray(r?.messages) ? r.messages.filter((m) => typeof m?.id === 'string' && typeof m?.text === 'string') : [];
    },
    async ack(tool, session, results) {
      await post('/api/external/inbox/ack', { tool, session, results });
    },
    async usage(tool, windows, fetchedAt) {
      await post('/api/external/usage', { tool, windows, fetchedAt });
    },
  };
}
