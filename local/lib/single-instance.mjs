// 一台设备上只跑一个上报器（远程模式一个、本地办公室那个一个）。
// Windows 上「停止计划任务」只结束它启动的 conhost，node 子进程会留下来接着跑——手里可能还是旧的密钥，
// 和新启动的那个重复上报。所以新实例启动时占一个本机回环端口当锁：端口被占着就请占着的那个退出，自己再占上。
// --once / --dry-run 这种只看一眼的运行不抢锁。
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

/** 远程模式和本地模式各用一个端口（只在本机回环上，和 Habblaud 的 4747 / 4748 错开）。 */
export const LOCK_PORTS = { remote: 47479, local: 47478 };

/** 锁文件按端口分开：远程模式和本地模式各一个，互不覆盖对方记的密钥。 */
export function lockFileFor(home, port = LOCK_PORTS.remote) {
  return path.join(home, `.office-reporter.${port}.lock`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tryListen(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', (e) => resolve({ error: e }));
    server.listen(port, '127.0.0.1', () => resolve({ server }));
  });
}

/** 请占着端口的旧实例退出：它只认自己写进锁文件的那串随机密钥。true = 它答应了。 */
function askOldToLeave(port, lockFile, timeoutMs) {
  let secret;
  try {
    secret = JSON.parse(fs.readFileSync(lockFile, 'utf8')).secret;
  } catch {
    return Promise.resolve(false);
  }
  if (typeof secret !== 'string' || !secret) return Promise.resolve(false);
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    let done = false;
    let buf = '';
    const finish = (ok) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.on('error', () => finish(false));
    socket.on('connect', () => socket.write(`${secret}\n`));
    socket.on('data', (d) => {
      buf += d.toString('utf8');
      if (buf.includes('bye')) finish(true);
    });
    socket.on('close', () => finish(buf.includes('bye')));
  });
}

function serve(server, { port, lockFile, log, exit, replaced }) {
  const secret = randomBytes(18).toString('base64url');
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, port, secret, since: new Date().toISOString() }), { mode: 0o600 });
  server.on('connection', (socket) => {
    let buf = '';
    socket.on('error', () => {});
    socket.on('data', (d) => {
      buf += d.toString('utf8');
      if (buf.length > 200) {
        socket.destroy();
        return;
      }
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (line.trim() !== secret) return;
      socket.end('bye\n', () => {
        log('a newer reporter is taking over (it has the current config); this one is exiting');
        server.close();
        exit(0);
      });
    });
  });
  return {
    held: true,
    replaced,
    detail: replaced ? 'an older reporter was asked to exit' : '',
    close: () => new Promise((r) => server.close(r)),
  };
}

/**
 * 占锁。held = 这个进程现在持有锁；replaced = 刚让一个旧实例退出了。
 * 端口被别的程序占着（不是上报器）不算失败：照常运行，只是这台设备上没法保证只有一个。
 */
export async function claimSingleInstance({ port, lockFile, log = () => {}, exit = (code) => process.exit(code), timeoutMs = 2500 }) {
  let first = await tryListen(port);
  if (first.server) return serve(first.server, { port, lockFile, log, exit, replaced: false });
  if (first.error?.code !== 'EADDRINUSE') return { held: false, replaced: false, detail: first.error?.message, close: async () => {} };

  const asked = await askOldToLeave(port, lockFile, timeoutMs);
  if (!asked) return { held: false, replaced: false, detail: `port ${port} is used by another program`, close: async () => {} };
  for (let i = 0; i < 40 && !first.server; i++) {
    await sleep(100);
    first = await tryListen(port);
    if (first.error?.code !== 'EADDRINUSE') break;
  }
  if (!first.server) return { held: false, replaced: false, detail: 'the older reporter did not leave', close: async () => {} };
  return serve(first.server, { port, lockFile, log, exit, replaced: true });
}

/** 锁文件里记的那个上报器还在不在（--status 用；不是自己才算）。 */
export function runningInstance(lockFile) {
  try {
    const { pid, since } = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return null;
    process.kill(pid, 0); // 信号 0：只看进程在不在，真的发信号
    return { pid, since };
  } catch {
    return null;
  }
}
