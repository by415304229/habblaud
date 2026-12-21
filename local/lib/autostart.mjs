// 把上报器注册成开机自启：Windows 计划任务 / macOS launchd / Linux systemd 用户服务。
// 这里只管「生成什么」和「配置文件长什么样」，全是纯函数，好测；真正动手的是 reporter.mjs --install。
//
// 密钥永远不写进命令行：计划任务、launchd、systemd 里只有 node、脚本路径和日志路径，
// OFFICE_URL / OFFICE_TOKEN 从每台设备自己的配置文件（~/.office-reporter.env）里读。
import path from 'node:path';
import os from 'node:os';

export const TASK_NAME = 'HabblaudOfficeReporter';
export const LABEL = 'top.by1994.office-reporter';
export const UNIT = 'office-reporter';
export const DESCRIPTION = 'Habblaud office reporter: tells https://office.by1994.top what the agents on this device are doing.';
export const CONFIG_KEYS = ['OFFICE_URL', 'OFFICE_TOKEN', 'OFFICE_DEVICE', 'REPORT_TRANSCRIPT', 'REPORT_PRESENCE_MIN'];

const psQuote = (s) => `'${String(s).replace(/'/g, "''")}'`;
const xmlEscape = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** systemd 的 ExecStart：有空白就加引号，反斜杠、引号和 % 要转义（%h 这类说明符也会被吃掉）。 */
export function unitQuote(s) {
  const t = String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%');
  return /[\s"]/.test(t) ? `"${t}"` : t;
}

/** 自启动时跑的那条命令：node + 上报器 + 日志文件。 */
export function commandOf({ node, script, cwd, log }) {
  return { node, script, cwd, log };
}

/** 配置文件：KEY=VALUE 一行一条，# 开头是注释，值两边成对的引号会被去掉。 */
export function parseEnvFile(text) {
  const out = {};
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (m) out[m[1]] = m[2].trim().replace(/^"(.*)"$/s, '$1').replace(/^'(.*)'$/s, '$1');
  }
  return out;
}

/**
 * 把新的值写进配置文件的文字：我们管的那几个键（CONFIG_KEYS）按固定顺序写在开头，
 * 用户自己写的注释和别的键原样保留在后面。空值不写（不会把已有的密钥抹掉）。
 */
export function upsertEnvFile(text, values) {
  const merged = { ...parseEnvFile(text) };
  for (const k of CONFIG_KEYS) {
    if (values[k] !== undefined && values[k] !== '') merged[k] = String(values[k]).trim();
  }
  const rest = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const t = line.trim();
    const key = /^([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(t)?.[1];
    if (key && CONFIG_KEYS.includes(key)) continue;
    if (/^# (办公室上报器的配置|这里有密钥|改了之后)/.test(t)) continue;
    rest.push(line);
  }
  while (rest.length && !rest[0].trim()) rest.shift();
  while (rest.length && !rest.at(-1).trim()) rest.pop();
  const header = ['# 办公室上报器的配置（每台设备一份）。', '# 这里有密钥：不要提交到任何仓库，也不要写进会同步出去的记忆。', '# 改了之后重新运行  node local/reporter.mjs --install  让它生效。', ''];
  const body = CONFIG_KEYS.filter((k) => merged[k] !== undefined).map((k) => `${k}=${merged[k]}`);
  const user = rest.join('\n');
  return `${[...header, ...body].join('\n')}\n${user ? `\n${user}\n` : ''}`;
}

/**
 * Windows：当前用户的计划任务，登录时启动（不需要管理员）。
 * 经 conhost --headless 跑，不弹黑窗口。conhost 不管里面的程序怎么退出，自己一律按 0 退出，所以
 * 「失败后重启」指望不上；靠的是另一条规则：每 2 分钟触发一次，已经在跑就不重复启动（IgnoreNew）——
 * 不管它是怎么停的，最迟两分钟被拉回来。
 */
export function windowsPs1(cmd, { kind = 'install', name = TASK_NAME, everyMinutes = 2 } = {}) {
  const user = '([System.Security.Principal.WindowsIdentity]::GetCurrent().Name)';
  const argument = `--headless "${cmd.node}" "${cmd.script}" --log "${cmd.log}"`;
  if (kind === 'uninstall') {
    return [
      "$ErrorActionPreference = 'Stop'",
      `$name = ${psQuote(name)}`,
      `Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue`,
      `Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue`,
      '',
    ].join('\n');
  }
  if (kind === 'status') {
    return [
      "$ErrorActionPreference = 'Stop'",
      `$name = ${psQuote(name)}`,
      `$t = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue`,
      'if (-not $t) { Write-Output \'{"installed":false}\'; exit 0 }',
      '$i = Get-ScheduledTaskInfo -TaskName $name',
      '[PSCustomObject]@{ installed = $true; state = [string]$t.State; lastRun = $i.LastRunTime.ToString("o"); lastResult = $i.LastTaskResult } | ConvertTo-Json -Compress',
      '',
    ].join('\n');
  }
  return [
    "$ErrorActionPreference = 'Stop'",
    `$name = ${psQuote(name)}`,
    `$conhost = Join-Path $env:SystemRoot 'System32\\conhost.exe'`,
    `$action = New-ScheduledTaskAction -Execute $conhost -Argument ${psQuote(argument)} -WorkingDirectory ${psQuote(cmd.cwd)}`,
    `$trigger = New-ScheduledTaskTrigger -AtLogOn -User ${user}`,
    `$watchdog = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(${everyMinutes}) -RepetitionInterval (New-TimeSpan -Minutes ${everyMinutes}) -RepetitionDuration (New-TimeSpan -Days 3650)`,
    '$settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew',
    `$principal = New-ScheduledTaskPrincipal -UserId ${user} -LogonType Interactive -RunLevel Limited`,
    `Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger, $watchdog -Settings $settings -Principal $principal -Description ${psQuote(DESCRIPTION)} -Force | Out-Null`,
    `Start-ScheduledTask -TaskName $name`,
    `Write-Output 'started'`,
    '',
  ].join('\n');
}

/** macOS：~/Library/LaunchAgents 里的一个 plist，登录就加载，退了就拉起来。 */
export function launchdPlist(cmd, { label = LABEL } = {}) {
  const s = (v) => `<string>${xmlEscape(v)}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${s(label)}
  <key>ProgramArguments</key>
  <array>
    ${s(cmd.node)}
    ${s(cmd.script)}
    ${s('--log')}
    ${s(cmd.log)}
  </array>
  <key>WorkingDirectory</key>
  ${s(cmd.cwd)}
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>StandardOutPath</key>
  ${s(cmd.log)}
  <key>StandardErrorPath</key>
  ${s(cmd.log)}
  <key>ProcessType</key>
  <string>Background</string>
</dict>
</plist>
`;
}

/** Linux：systemd 用户服务（~/.config/systemd/user）。 */
export function systemdUnit(cmd, { unit = UNIT } = {}) {
  return `[Unit]
Description=Habblaud office reporter
Documentation=https://github.com/by415304229/habblaud/tree/office/local
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=${unitQuote(cmd.node)} ${unitQuote(cmd.script)} --log ${unitQuote(cmd.log)}
WorkingDirectory=${unitQuote(cmd.cwd)}
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
`;
}

/** 这个平台自启动文件放哪、日志放哪。 */
export function autostartPaths({ home = os.homedir(), platform = process.platform, label = LABEL, unit = UNIT } = {}) {
  if (platform === 'win32') return { kind: 'windows', log: path.join(home, '.office-reporter.log'), configFile: path.join(home, '.office-reporter.env') };
  if (platform === 'darwin') {
    return {
      kind: 'launchd',
      log: path.join(home, 'Library', 'Logs', 'office-reporter.log'),
      configFile: path.join(home, '.office-reporter.env'),
      plist: path.join(home, 'Library', 'LaunchAgents', `${label}.plist`),
    };
  }
  return {
    kind: 'systemd',
    log: path.join(home, '.office-reporter.log'),
    configFile: path.join(home, '.office-reporter.env'),
    unit: path.join(home, '.config', 'systemd', 'user', `${unit}.service`),
  };
}
