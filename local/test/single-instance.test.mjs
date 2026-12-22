import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { claimSingleInstance, runningInstance } from '../lib/single-instance.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tmpDirs = [];
after(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

function tmpLock() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-lock-'));
  tmpDirs.push(dir);
  return path.join(dir, 'lock');
}

test('a newer instance makes the older one exit and takes its place', async () => {
  const port = await freePort();
  const lockFile = tmpLock();
  let exited = 0;
  const older = await claimSingleInstance({ port, lockFile, exit: () => { exited += 1; } });
  assert.equal(older.held, true);
  assert.equal(older.replaced, false);

  const newer = await claimSingleInstance({ port, lockFile, exit: () => { exited += 100; } });
  assert.equal(newer.held, true);
  assert.equal(newer.replaced, true);
  await sleep(300);
  assert.equal(exited, 1, 'the older instance exited exactly once');
  assert.equal(runningInstance(lockFile), null, 'the lock now belongs to this process');
  await newer.close();
});

test('a program that is not a reporter keeps its port; the reporter runs on without the lock', async () => {
  const port = await freePort();
  const lockFile = tmpLock();
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.ppid, port, secret: 'stale' }));
  // 一个只会接受连接、什么都不回的程序（要读一下连接，否则它那边永远等不到对方关闭，测试收不了尾）
  const other = net.createServer((socket) => {
    socket.resume();
    socket.on('error', () => {});
  });
  await new Promise((r) => other.listen(port, '127.0.0.1', r));

  const t0 = Date.now();
  const r = await claimSingleInstance({ port, lockFile, timeoutMs: 300 });
  assert.equal(r.held, false);
  assert.equal(r.replaced, false);
  assert.match(r.detail, /another program/);
  assert.ok(Date.now() - t0 < 2000, 'it did not wait for the 4-second grace period');
  assert.ok(other.listening, 'the other program was not disturbed');
  await new Promise((r) => other.close(r));
});

test('--status can tell whether another reporter is alive from the lock file', async () => {
  const lockFile = tmpLock();
  assert.equal(runningInstance(lockFile), null, 'no lock file yet');
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.ppid, since: 'x' }));
  assert.equal(runningInstance(lockFile)?.pid, process.ppid, 'a live pid is reported');
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 0x7ffffff0 }));
  assert.equal(runningInstance(lockFile), null, 'a dead pid is not');
  fs.writeFileSync(lockFile, 'not json');
  assert.equal(runningInstance(lockFile), null, 'a corrupt lock file is ignored');
});
