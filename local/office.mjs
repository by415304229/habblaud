#!/usr/bin/env node
// 一键启动：拉起 Habblaud 和上报器，打开浏览器；Ctrl+C 一起退出。
//   node local/office.mjs            # 默认 http://localhost:4747
//   node local/office.mjs --no-open  # 不自动开浏览器
//   node local/office.mjs --verbose  # 上报器每发一个事件都打印一行
//   node local/office.mjs --no-transcript  # 不读也不传对话内容（点开小人就没有终端看）
// 端口用 HABBLAUD_PORT 改；界面语言默认英文（Habblaud 没有中文，不设的话中文系统上会落到葡语）。
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = process.env.HABBLAUD_PORT || '4747';
const url = `http://localhost:${port}`;
const env = { ...process.env, HABBLAUD_PORT: port, HABBLAUD_LANG: process.env.HABBLAUD_LANG || 'en' };

if (!fs.existsSync(path.join(root, 'dist', 'server', 'index.js'))) {
  console.log('[office] first run: building habblaud (npm run build)…');
  const build = spawnSync('npm', ['run', 'build'], { cwd: root, stdio: 'inherit', shell: true });
  if (build.status !== 0) {
    console.error('[office] build failed');
    process.exit(build.status ?? 1);
  }
}

const node = process.execPath;
const server = spawn(node, [path.join('dist', 'server', 'index.js')], { cwd: root, env, stdio: 'inherit' });
// --local：本地办公室里的上报器只跟本机的 Habblaud 说话（哪怕这台设备配置过服务器，见 reporter.mjs --install）
const extra = ['--verbose', '--no-transcript'].filter((flag) => process.argv.includes(flag));
const reporterArgs = [path.join('local', 'reporter.mjs'), '--local', ...extra];
const reporter = spawn(node, reporterArgs, { cwd: root, env, stdio: 'inherit' });

let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of [reporter, server]) if (child.exitCode == null) child.kill();
  setTimeout(() => process.exit(code), 300).unref();
}
server.on('exit', (code) => stop(code ?? 0));
reporter.on('error', (e) => console.error(`[office] reporter could not start: ${e.message}`));
// Ctrl+C 子进程也收到了：先让 Habblaud 自己收尾（它会落盘统计），两秒后还没退再强制结束
process.on('SIGINT', () => {
  stopping = true;
  setTimeout(() => stop(0), 2_000).unref();
});

if (!process.argv.includes('--no-open')) {
  (async () => {
    for (let i = 0; i < 60 && !stopping; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1_000) });
        if (res.ok || res.status === 404) break; // 404 也说明服务起来了
      } catch {
        // 还没起来，半秒后再试
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (stopping) return;
    const opener = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
    spawn(opener[0], opener[1], { stdio: 'ignore', detached: true }).on('error', () => console.log(`[office] open ${url} in your browser`));
  })();
}
