# local/ — 让 Habblaud 认识 ZCode、dsh 和 Strata

[habblaud](https://github.com/marmottajr/habblaud) 原生只认 Claude Code、Codex、Grok Build、OpenCode。
这个目录里是一个旁挂的**上报器**：每秒读一次本机 ZCode / dsh / Strata 落在磁盘上的状态，
把变化翻译成 habblaud 现成的「外部事件」（`POST /api/external/events`），把新出现的对话传给它的终端。

- habblaud 本体只多了一个小补丁，为的是让外部 Agent 也能有终端（见最后一节）；其余没改。
- 上报器、补丁和服务器部署都在 fork 的 `office` 分支上（`by415304229/habblaud`），上游是 `marmottajr/habblaud`。
- 上报器**只读**：不改任何 Agent 的文件和配置，不碰任何凭据文件。为了终端，它会读对话内容——读什么、怎么关，见「点开小人看终端」。
- 纯 Node 内置模块，零依赖；需要 Node 22.13 以上。

## 装到一台设备上（登录就上报）

这是「每台设备都保证上报」靠的东西。办公室在服务器上（`https://office.by1994.top`，见 `deploy/README.md`），
每台设备只要这样装一次：

```bash
git clone -b office https://github.com/by415304229/habblaud.git
node habblaud/local/reporter.mjs --install --url https://office.by1994.top --token <上报密钥>
node habblaud/local/reporter.mjs --status
```

- `--install` 把地址、密钥和设备名存进这台设备的 `~/.office-reporter.env`（权限 600），然后注册成**登录就启动、停了自动再起**：
  Windows 是当前用户的计划任务 `HabblaudOfficeReporter`（不弹窗口、不需要管理员；它每 2 分钟检查一次，上报器不在就拉起来，
  在跑就什么都不做），macOS 是 LaunchAgent `top.by1994.office-reporter`，Linux 是 systemd 用户服务 `office-reporter`。
  密钥不在任何命令行里。
- 设备名默认用主机名，它在办公室里就是房间名（`C:/Devices/<设备名>`）；想换加 `--device <名字>`。
- `--status`：装了没、在不在跑、往哪儿报、最近的日志。`--uninstall`：取消自启动（配置文件留着，要删自己删）。
- 一台设备上只会跑一个上报器：再启动一个，新的会让旧的退出（Windows 上停计划任务不会结束 node 子进程，
  全靠这个保证不重复上报、不会有一个拿着旧密钥一直发）。`--status` 里有在跑的那个的 pid。
- 用量也一起报：会话累计的 token（输入、输出两个数，ZCode 从它的 cli 库读，dsh / Strata 从会话记录读）。没有价格表，所以没有费用。
- 上报密钥在服务器上的 `deploy/.env` 里（`OFFICE_TOKEN`）。它不要进任何仓库，也不要写进会同步出去的记忆。
- 不想让某台设备读、传对话：编辑 `~/.office-reporter.env` 加一行 `REPORT_TRANSCRIPT=0`，再 `--install` 一次。
- 更新上报器：`git pull` 之后再跑一次 `--install`（会重启它）。

## 本机也放一间办公室（可选）

服务器不是必须的。想让 habblaud 直接跑在这台电脑上：

```bash
node local/office.mjs            # 拉起 habblaud + 上报器，打开 http://localhost:4747
node local/office.mjs --no-open  # 不自动开浏览器
node local/office.mjs --no-transcript  # 不读也不传对话内容
```

Windows 上也可以直接双击 `local\office.cmd`。第一次会自动构建（`npm run build`），所以要先 `npm install`。Ctrl+C 一起退出。
端口用 `HABBLAUD_PORT` 改。这个本地上报器只跟本机的 habblaud 说话，**不受** `~/.office-reporter.env` 的影响，
所以「本地办公室」和「往服务器上报」可以同时开着。

**第一次打开后，把界面语言改成英文**：右上角设置（齿轮）→ *Idioma da interface* → *English*。
habblaud 没有中文，而界面语言是按浏览器语言自动选的，中文浏览器会落到葡语；这个选择存在浏览器里，每个浏览器设一次就行。

## 单独用上报器

```bash
node local/reporter.mjs --once     # 只读一轮，列出在线会话后退出（不发送）
node local/reporter.mjs --dry-run  # 只打印会发的事件和对话
node local/reporter.mjs --verbose  # 正常运行，每次发送都打印
node --test local/test/local.test.mjs local/test/transcript.test.mjs local/test/autostart.test.mjs
```

配置的优先级：命令行 > 环境变量 > `~/.office-reporter.env`（`--config <文件>` 换一个）。

| 变量 | 默认 | 含义 |
|---|---|---|
| `OFFICE_URL` | 未设 | 办公室地址。设了就往服务器报；不设就发给本机的 habblaud |
| `OFFICE_TOKEN` | 未设 | 上报密钥（`Authorization: Bearer`） |
| `OFFICE_DEVICE` | 主机名 | 设备名 = 办公室里的房间名 |
| `REPORT_TRANSCRIPT` | `1` | `0` = 不读也不传对话 |
| `REPORT_PRESENCE_MIN` | `30` | dsh / Strata 多少分钟没动静算离线 |
| `HABBLAUD_PORT` | `4747` | 单机模式下 habblaud 的端口 |
| `HABBLAUD_LANG` | `en`（由 office.mjs 设） | 服务端拼出的文字用什么语言。界面语言不归它管，见上面的说明 |

## 点开小人看终端

点开一个 ZCode / dsh 的小人，终端面板和 Claude Code 的小人是一样的：你说的话、助手的回复和思考、
每次工具调用（读哪个文件、改了什么、跑了什么命令）、工具的结果。它在等批准时，那次调用要等你批下来才出现。

这不是完整的会话历史。上报器**启动时**补一段最近的（ZCode 最近 60 段对话，dsh 最近 50 个事件），
之后只收新产生的；habblaud 重启后，上报器重建小人时会再补回最近的一段。

**这一功能会读取并发送对话内容**，往服务器报的模式下就是发到服务器上：

| 读什么 | 最多保留 |
|---|---|
| 你说的话、助手的回复 | 每段 20,000 字符 |
| 助手的思考 | 每段 8,000 字符 |
| 工具的入参（命令、文件路径、要写入的正文……） | 每个字段 4,000 字符 |
| 工具的输出 | 4,000 字符 / 120 行 |

不读的照旧不读：凭据文件、Agent 的配置。不想让它读对话，用 `--no-transcript`（或 `REPORT_TRANSCRIPT=0`）：
状态、气泡、举手这些都照常，只是点开小人看不到终端。

habblaud 那边把收到的对话存在数据目录下的 `external/<工具>/<会话>.jsonl`，会话离开时删掉；它每次启动会清掉上一次剩下的。

## 它怎么判断状态

| 办公室里的样子 | 触发条件 |
|---|---|
| 小人进场 | ZCode：会话被一个活着的进程持有。dsh / Strata：最近 30 分钟有动静 |
| 敲键盘，气泡显示在读 / 改 / 跑什么 | 回合进行中，且每次新的工具调用各报一次 |
| 气泡变成 ⏳「N 分钟: …」 | 一条命令跑了超过 1 / 5 / 15 分钟（各提醒一次） |
| 举手等你 | ZCode：有工具调用在等批准，或在等你回答问题。dsh：有 `approval/asked` 没批 |
| 起身闲逛 | 回合结束。如果回合是失败收尾，会先冒一个 ⚠ |
| 离开工位 | ZCode：进程退出。dsh / Strata：超过 30 分钟没动静 |

房间按项目分：ZCode 挂在 `.zcode/workspace` 下的会话，有项目名的进 `ZCode/<项目名>`，没有的统一进
`ZCode/Scratch`；其余用真实目录。往服务器报的时候，房间按**设备**分（`C:/Devices/<设备名>`）。

habblaud 没开时上报器不报错，每 5 秒重试；连上后把所有小人原样重建。habblaud 重启过（哪怕是两次心跳之间偷偷重启的）
也一样：上报器一发现请求被拒，就当它忘了这些会话，下一秒重建。

## 数据来源（全部只读）

- ZCode：`~/.zcode/cli/db/db.sqlite`、`~/.zcode/v2/tasks-index.sqlite`（`node:sqlite` 以 `readOnly` 打开）。
  状态来自在线表、消息表和任务索引；终端里的对话来自消息表里的每一段（`part`）。
- dsh：`~/.dsh/storages/session_projcache/sessions/*.json` + `~/.dsh/sessions/**/session.v*.jsonl.zstd`
- Strata：`~/.strata/data/agent/home/` 下同样的结构

## 已知限制

- 这些小人在 habblaud 里是「外部 Agent」：**没有会话历史面板、token 统计**，也不能在办公室里批准或发消息。
- 终端里只有上报器开着的那段时间加上启动时补的一段，不是完整历史。
- **没有「等命令」的爆米花动画**（外部事件只有 6 种，不含这一种），长命令只显示为 ⏳ 气泡。
- dsh / Strata 的「在线」是按最近活动时间推定的：终端开着但半小时没动，小人也会先离开。
- ZCode 和 dsh 都是靠读它们的内部数据，版本更新后字段变了会读不到——上报器会降级并在日志里提示，不会崩溃。
- dsh 的终端只在测试里用真实格式的日志走过，没有对着一个正在跑的 dsh 会话实测过。
- 自启动只在 Windows 上实测过（包括杀掉之后两分钟内自己回来）；macOS（launchd）和 Linux（systemd）的写法是标准的，但没在真机上跑过。

## 文件

| 文件 | 作用 |
|---|---|
| `office.mjs` | 本地办公室一键启动（`office.cmd` 是给它的双击入口） |
| `reporter.mjs` | 主程序：`--install / --status / --uninstall`，以及每秒轮询 → 只把变化发出去 → 心跳 → 传对话 |
| `lib/diff.mjs` | 「前后两轮快照」→「事件」的翻译（纯函数） |
| `lib/transcript.mjs` | 把一段对话写成 habblaud 终端认的格式（Claude Code 的 transcript JSONL），并按上限截短 |
| `lib/autostart.mjs` | 配置文件的读写，三个平台自启动内容（计划任务 / plist / systemd 单元）的生成 |
| `adapters/zcode.mjs` | 读 ZCode 的两个 SQLite 库：状态 + 对话 |
| `adapters/dsh.mjs` | 读 dsh / Strata 的状态缓存和会话日志：状态 + 对话 |
| `test/*.test.mjs` | 测试 |

## habblaud 本体的补丁

habblaud 的外部 Agent 本来没有对话文件，所以点开小人只会看到
"Couldn't open the terminal. This only works with local access, while the agent is still open."
补丁加了 `POST /api/external/transcript`：谁发事件，谁就可以顺手把对话行也发过来，habblaud 存成文件后，终端按原生 Agent 的方式去读它。

改动都在这几处（外加对应的测试）：

| 文件 | 改了什么 |
|---|---|
| `server/sources/external/source.ts` | 每个会话可以带一个对话文件；`appendTranscript()` 收行；会话结束时删文件；启动时清掉上一次剩下的 |
| `server/external/http.ts`、`server/http/app.ts`、`server/index.ts` | 新路由的校验和接线；对话文件放在数据目录的 `external/` 下 |

补丁和这个目录都在 fork 的 `office` 分支上。跟上游同步：

```bash
git remote add upstream https://github.com/marmottajr/habblaud.git     # 只做一次
git fetch upstream
git rebase upstream/main                                                # 有冲突只会在上面这几个文件里
npm install && npm run build                                            # 之后照常 node local/office.mjs
```

想让 habblaud 回到原样：`git checkout v1.0.12 -- server/` 然后 `npm run build`，上报器照常工作，只是终端回到那句提示。
