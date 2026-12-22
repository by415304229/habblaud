// 把办公室的钩子装进 ZCode 的配置（~/.zcode/cli/config.json 的 hooks 那一块），或者拆掉。别的键一个字不碰。
//
// ZCode 的钩子长这样（configuration-file hooks；要 hooks.enabled: true 才会跑）：
//   "hooks": { "enabled": true, "events": { "Stop": [ { "hooks": [ { "type": "process", "command": "<node>", "args": ["…"], "timeoutMs": 20000 } ] } ] } }
// 同一个事件可以有好几组（比如已有的 obsidian-memory 的 Stop 钩子），我们往后面加自己的两组，不动别人的。
import fs from 'node:fs';
import path from 'node:path';

const EVENTS = ['Stop', 'UserPromptSubmit'];

/** 我们的那一组长什么样（靠脚本路径认出来是我们加的）。 */
function group(node, script) {
  return { hooks: [{ type: 'process', command: node, args: [script], timeoutMs: 20_000 }] };
}

const ours = (g, script) => Array.isArray(g?.hooks) && g.hooks.some((h) => Array.isArray(h?.args) && h.args.includes(script));

/** 配置文件原来的缩进（2 空格或制表符），写回去的时候保持。 */
function indentOf(text) {
  return /^\{\r?\n([ \t]+)"/.exec(text)?.[1] ?? '  ';
}

/**
 * 加上钩子。返回 { changed, backup, events }：changed = 文件动没动；backup = 改之前留的那份（没动就没有）。
 * 已经有我们的一组（哪怕 node 换了路径）就不重复加，只把它更新成现在这个样子。
 */
export function installZCodeHooks({ configFile, node, script, now = Date.now }) {
  const text = fs.existsSync(configFile) ? fs.readFileSync(configFile, 'utf8') : '';
  const config = text.trim() ? JSON.parse(text) : {};
  const before = JSON.stringify(config);
  const hooks = config.hooks && typeof config.hooks === 'object' ? config.hooks : (config.hooks = {});
  const events = hooks.events && typeof hooks.events === 'object' ? hooks.events : (hooks.events = {});
  hooks.enabled = true;
  for (const event of EVENTS) {
    const list = Array.isArray(events[event]) ? events[event] : (events[event] = []);
    const mine = list.filter((g) => ours(g, script));
    if (!mine.length) list.push(group(node, script));
    else for (const g of mine) Object.assign(g, group(node, script));
  }
  const after = JSON.stringify(config);
  if (after === before) return { changed: false, events: EVENTS };
  let backup;
  if (text.trim()) {
    backup = `${configFile}.bak-${new Date(now()).toISOString().replace(/[:.]/g, '-')}-before-office-hooks`;
    fs.copyFileSync(configFile, backup);
  }
  fs.writeFileSync(configFile, `${JSON.stringify(config, null, indentOf(text))}\n`);
  return { changed: true, backup, events: EVENTS };
}

/** 拆掉钩子（只拿走我们加的那两组；空下来的事件键也拿走，hooks.enabled 留着——别人的钩子可能还要它）。 */
export function removeZCodeHooks({ configFile, script }) {
  if (!fs.existsSync(configFile)) return { changed: false };
  const text = fs.readFileSync(configFile, 'utf8');
  const config = JSON.parse(text);
  const events = config.hooks?.events;
  if (!events || typeof events !== 'object') return { changed: false };
  const before = JSON.stringify(config);
  for (const event of EVENTS) {
    if (!Array.isArray(events[event])) continue;
    events[event] = events[event].filter((g) => !ours(g, script));
    if (!events[event].length) delete events[event];
  }
  if (JSON.stringify(config) === before) return { changed: false };
  fs.writeFileSync(configFile, `${JSON.stringify(config, null, indentOf(text))}\n`);
  return { changed: true };
}

/** 配置里现在装着的（给人看的）。 */
export function zcodeHooksState({ configFile, script }) {
  if (!fs.existsSync(configFile)) return { enabled: undefined, events: [] };
  try {
    const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    const events = config.hooks?.events ?? {};
    return { enabled: config.hooks?.enabled === true, events: EVENTS.filter((e) => Array.isArray(events[e]) && events[e].some((g) => ours(g, script))) };
  } catch {
    return { enabled: undefined, events: [] };
  }
}

export const ZCODE_CONFIG = (home) => path.join(home, '.zcode', 'cli', 'config.json');
export { EVENTS as HOOK_EVENTS };
