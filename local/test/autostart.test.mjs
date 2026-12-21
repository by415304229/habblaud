// 「装到一台设备上」这条线的测试：配置文件、各平台的自启动内容、命令行开关。
//   node --test local/test/autostart.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LABEL, TASK_NAME, UNIT, autostartPaths, launchdPlist, parseEnvFile, systemdUnit, upsertEnvFile, windowsPs1 } from '../lib/autostart.mjs';
import { parseArgs } from '../reporter.mjs';

const cmd = { node: 'C:\\Program Files\\nodejs\\node.exe', script: 'C:\\Users\\me\\code\\habblaud\\local\\reporter.mjs', cwd: 'C:\\Users\\me\\code\\habblaud', log: 'C:\\Users\\me\\.office-reporter.log' };

// ---------------------------------------------------------------- 配置文件

test('the config file is KEY=VALUE with comments and optional quotes', () => {
  const v = parseEnvFile(`# note\r\nOFFICE_URL=https://office.example.com \r\nOFFICE_TOKEN="s3cret"\n  OFFICE_DEVICE = 'MacBook Pro' \n\nnot a pair\n`);
  assert.deepEqual(v, { OFFICE_URL: 'https://office.example.com', OFFICE_TOKEN: 's3cret', OFFICE_DEVICE: 'MacBook Pro' });
  assert.deepEqual(parseEnvFile(''), {});
  assert.deepEqual(parseEnvFile(undefined), {});
});

test('saving the config keeps what is there, never blanks out a token, and leaves the user\'s own lines alone', () => {
  const first = upsertEnvFile('', { OFFICE_URL: 'https://office.example.com', OFFICE_TOKEN: 's3cret', OFFICE_DEVICE: 'Mac' });
  assert.equal(first.includes('s3cret'), true);
  assert.match(first, /^# 办公室上报器的配置[^\n]*\n# 这里有密钥[^\n]*\n# 改了之后[^\n]*\n\nOFFICE_URL=https:\/\/office\.example\.com\nOFFICE_TOKEN=s3cret\nOFFICE_DEVICE=Mac\n$/);

  const mine = `${first}# mine\nMY_OWN_KEY=1\n`;
  const again = upsertEnvFile(mine, { OFFICE_TOKEN: '', OFFICE_DEVICE: 'MacBook-Pro' }); // 空值不抹掉已有的密钥
  const v = parseEnvFile(again);
  assert.deepEqual(v, { OFFICE_URL: 'https://office.example.com', OFFICE_TOKEN: 's3cret', OFFICE_DEVICE: 'MacBook-Pro', MY_OWN_KEY: '1' });
  assert.equal(again.match(/OFFICE_TOKEN/g).length, 1); // 不重复
  assert.ok(again.indexOf('# mine') > again.indexOf('OFFICE_DEVICE=')); // 用户自己的行跟在后面
  assert.ok(again.indexOf('办公室上报器的配置') === again.lastIndexOf('办公室上报器的配置')); // 头说明也只有一份
});

test('the command line beats the environment, which beats the config file', () => {
  const file = parseEnvFile('OFFICE_URL=https://file.example\nOFFICE_TOKEN=file-token\nOFFICE_DEVICE=File\nREPORT_TRANSCRIPT=0\n');
  const env = { OFFICE_TOKEN: 'env-token' };
  const a = parseArgs([], { ...file, ...env });
  assert.deepEqual([a.url, a.token, a.device, a.transcript], ['https://file.example', 'env-token', 'File', false]);
  const b = parseArgs(['--url', 'https://cli.example', '--device', 'CLI'], { ...file, ...env });
  assert.deepEqual([b.url, b.token, b.device], ['https://cli.example', 'env-token', 'CLI']);
  const c = parseArgs(['--install', '--local', '--status', '--uninstall', '--config', 'x.env', '--log', 'y.log']);
  assert.deepEqual([c.install, c.local, c.status, c.uninstall, c.config, c.log], [true, true, true, true, 'x.env', 'y.log']);
  assert.equal(parseArgs(['--no-transcript'], { REPORT_TRANSCRIPT: '1' }).transcript, false);
});

// ---------------------------------------------------------------- Windows

test('Windows: a logon task for the current user that hides the window, carries no token, and comes back by itself', () => {
  const ps = windowsPs1(cmd, { kind: 'install' });
  assert.ok(ps.includes(`$name = '${TASK_NAME}'`));
  assert.ok(ps.includes(`-Argument '--headless "C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\me\\code\\habblaud\\local\\reporter.mjs" --log "C:\\Users\\me\\.office-reporter.log"'`));
  assert.ok(ps.includes(`-WorkingDirectory '${cmd.cwd}'`));
  assert.ok(ps.includes('New-ScheduledTaskTrigger -AtLogOn -User'));
  // conhost 一律按 0 退出，所以不能靠「失败后重启」：每 2 分钟触发一次，已经在跑就不重复启动
  assert.ok(ps.includes('New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) -RepetitionInterval (New-TimeSpan -Minutes 2)'));
  assert.ok(ps.includes('-Trigger $trigger, $watchdog') && ps.includes('-MultipleInstances IgnoreNew'));
  assert.ok(windowsPs1(cmd, { kind: 'install', everyMinutes: 5 }).includes('-RepetitionInterval (New-TimeSpan -Minutes 5)'));
  assert.ok(ps.includes('New-ScheduledTaskPrincipal -UserId') && ps.includes('-LogonType Interactive -RunLevel Limited')); // 不需要管理员
  assert.ok(ps.includes('-RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)') && ps.includes('-ExecutionTimeLimit ([TimeSpan]::Zero)')); // 不限时
  assert.ok(ps.includes('Register-ScheduledTask') && ps.includes('-Force') && ps.includes('Start-ScheduledTask'));
  assert.ok(!/s3cret|OFFICE_TOKEN/.test(ps)); // 密钥只在配置文件里
  assert.ok(/^[\x00-\x7F]*$/.test(ps)); // 纯 ASCII：不怕 PowerShell 按别的编码读
  // 路径里的单引号要写成两个
  const odd = windowsPs1({ ...cmd, log: "C:\\Users\\me\\it's.log" }, { kind: 'install' });
  assert.ok(odd.includes(`--log "C:\\Users\\me\\it''s.log"'`));

  const st = windowsPs1(cmd, { kind: 'status' });
  assert.ok(st.includes('Get-ScheduledTask -TaskName') && st.includes('ConvertTo-Json -Compress') && !st.includes('Register-ScheduledTask'));
  const un = windowsPs1(cmd, { kind: 'uninstall' });
  assert.ok(un.includes('Unregister-ScheduledTask') && un.includes('-Confirm:$false') && !un.includes('Register-ScheduledTask'));
});

// ---------------------------------------------------------------- macOS

test('macOS: a launch agent that starts at login and is kept alive', () => {
  const mac = { node: '/usr/local/bin/node', script: "/Users/me/code/hab blaud/local/reporter.mjs", cwd: '/Users/me/code/hab blaud', log: '/Users/me/Library/Logs/office-reporter.log' };
  const plist = launchdPlist(mac);
  assert.match(plist, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  for (const needle of [`<string>${LABEL}</string>`, `<string>${mac.node}</string>`, `<string>${mac.script}</string>`, '<string>--log</string>', `<string>${mac.log}</string>`, `<key>RunAtLoad</key>\n  <true/>`, `<key>KeepAlive</key>\n  <true/>`]) {
    assert.ok(plist.includes(needle), needle);
  }
  assert.ok(plist.includes('<string>a&amp;b</string>') === false);
  assert.ok(launchdPlist({ ...mac, cwd: '/a&b<c>' }).includes('<string>/a&amp;b&lt;c&gt;</string>')); // XML 转义
});

// ---------------------------------------------------------------- Linux

test('Linux: a systemd user service that always restarts, with paths quoted the systemd way', () => {
  const unit = systemdUnit({ node: '/usr/bin/node', script: '/home/me/code/hab blaud/local/reporter.mjs', cwd: '/home/me/code/hab blaud', log: '/home/me/100%/office.log' });
  assert.ok(unit.includes('ExecStart=/usr/bin/node "/home/me/code/hab blaud/local/reporter.mjs" --log /home/me/100%%/office.log'), unit);
  assert.ok(unit.includes('WorkingDirectory="/home/me/code/hab blaud"'));
  assert.ok(unit.includes('Restart=always') && unit.includes('WantedBy=default.target') && unit.includes('After=network-online.target'));
  assert.ok(!/OFFICE_TOKEN/.test(unit));
  const p = autostartPaths({ home: '/home/me', platform: 'linux' });
  assert.deepEqual(p, { kind: 'systemd', log: path.join('/home/me', '.office-reporter.log'), configFile: path.join('/home/me', '.office-reporter.env'), unit: path.join('/home/me', '.config', 'systemd', 'user', `${UNIT}.service`) });
});

test('where things live on each platform', () => {
  const home = path.join(os.tmpdir(), 'home-x');
  assert.equal(autostartPaths({ home, platform: 'win32' }).kind, 'windows');
  assert.equal(autostartPaths({ home, platform: 'darwin' }).plist, path.join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`));
  assert.equal(autostartPaths({ home, platform: 'darwin' }).log, path.join(home, 'Library', 'Logs', 'office-reporter.log'));
  for (const platform of ['win32', 'darwin', 'linux']) assert.equal(autostartPaths({ home, platform }).configFile, path.join(home, '.office-reporter.env'));
  assert.ok(fs.existsSync(path.join(os.tmpdir(), 'home-x')) === false); // 只是拼路径，不建目录
});
