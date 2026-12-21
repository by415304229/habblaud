# deploy/ — 把办公室放到服务器上

多台设备汇到一间办公室：**服务器上跑 habblaud，每台设备只跑上报器**（`local/reporter.mjs`），页面统一在
`https://office.by1994.top` 看。这个目录是服务器那一端的东西。

```
各台设备的上报器 ─┐ HTTPS + 密钥 ┌──────────────┐ 登录端口 4748 ┌──────────────┐
                  ├──────────────▶│ 1Panel 反向代理 │─────────────▶│   habblaud   │
浏览器 ───────────┘   HTTPS + 登录 │ (OpenResty)    │ 本机端口 4747 │  (容器，不对外) │
                                  └──────────────┘◀─────────────└──────────────┘
                                      只在 /api/external/events 和 /api/external/transcript 上校验密钥，
                                      把 Host 改写成 127.0.0.1:4747 再转给主端口（habblaud 只认「本机来的」）
```

## 一、服务器上（一次性）

先确认域名 `office.by1994.top` 解析到了这台服务器、安全组放行了 80 和 443。装法有两种，看服务器的情况：

**A. 预编译包（默认；服务器内存小，或者连不上 GitHub 时用这个）**

编译在一台开发机上做，服务器只拷贝产物，不装依赖、不编译：

```bash
# 开发机上（仓库目录里）
npm install && npm run build
bash deploy/pack-prebuilt.sh            # → habblaud-office-prebuilt.tgz，里面没有任何密钥

# 把包传到服务器（Workbench 的 upload、scp、1Panel 的文件管理都行），然后在服务器上：
mkdir -p /opt/habblaud-office && tar -xzf habblaud-office-prebuilt.tgz -C /opt/habblaud-office
sudo bash /opt/habblaud-office/deploy/install-server.sh --prebuilt
```

基底镜像优先用服务器上已有的 node 镜像（22.12 以上），一个都没有才拉 `node:24-alpine`。

**B. 从源码构建**（服务器能访问 GitHub、内存有余量时）

```bash
git clone -b office https://github.com/by415304229/habblaud.git /opt/habblaud-office
cd /opt/habblaud-office && sudo bash deploy/install-server.sh
```

`install-server.sh` 会生成上报密钥和页面登录密码（已有的 `deploy/.env` 里的不会动）、构建镜像、启动容器、
自己检查一遍，最后打印：页面登录的用户名和密码、上报密钥、下一步在 1Panel 里要贴的配置文件路径。

- 两个端口只监听服务器的 `127.0.0.1`（4747 给代理转过来的上报，4748 给代理转过来的页面），外面碰不到。
- 登录密码明文只留在服务器上的 `deploy/.secrets/office-login.txt`（权限 600）和终端输出里；容器拿到的是哈希。
- 上报密钥在服务器上的 `deploy/.env`（权限 600）里，**每台设备装上报器时要用它**。
- 想自己定密钥和密码（比如各台设备已经配好了，不想换）：用环境变量传，不出现在命令行和进程列表里——

  ```bash
  printf 'OFFICE_TOKEN=<密钥>\nOFFICE_PASSWORD=<密码>\n' > /run/office.env && chmod 600 /run/office.env
  ( set -a; . /run/office.env; set +a; sudo -E bash deploy/install-server.sh --prebuilt ); rm -f /run/office.env
  ```

- 密钥泄露了要换：换掉 `deploy/.env` 里的 `OFFICE_TOKEN` 再跑一次安装脚本（或者照上面用环境变量传新的），
  1Panel 里贴的 `proxy-locations.conf` 跟着换成新生成的，然后每台设备 `node local/reporter.mjs --install --token <新密钥>`。

## 二、1Panel 里建站（一次性）

1. **网站 → 创建网站**：类型选「反向代理」，主域名 `office.by1994.top`，代理地址 `http://127.0.0.1:4748`，创建。
2. **这个网站 → 配置文件**：把 `deploy/generated/proxy-locations.conf` 的全部内容贴进 `server { }` 里
   （放在 `include …/proxy/*.conf;` 那一行的前面），保存。
   这一段是上报器专用的两条规则：没有密钥一律 403；有密钥才改写 Host 转给主端口。
3. **这个网站 → HTTPS**：申请 Let's Encrypt 证书，开启「强制 HTTPS」。上报器只认有效的 HTTPS 证书。

然后打开 `https://office.by1994.top`，用安装脚本打印（或 `deploy/.secrets/office-login.txt` 里）的用户名密码登录。

## 三、每台设备（一次性）

设备上只需要 Node 22.13 以上和这个仓库（不用装依赖、不用构建）：

```bash
git clone -b office https://github.com/by415304229/habblaud.git
node habblaud/local/reporter.mjs --install --url https://office.by1994.top --token <服务器上 deploy/.env 里的 OFFICE_TOKEN>
node habblaud/local/reporter.mjs --status     # 装了没、在不在跑、往哪儿报、最近的日志
```

`--install` 把地址、密钥和设备名存进这台设备的 `~/.office-reporter.env`（权限 600），然后注册成登录就启动、
退了自动再起：Windows 是当前用户的计划任务（不弹窗口、不需要管理员），macOS 是 LaunchAgent，Linux 是 systemd 用户服务。
密钥不在任何命令行里，只有配置文件里有。想换设备名加 `--device <名字>`；不想要了 `--uninstall`（配置文件留着，自己删）。

不想让某台设备读、传对话内容：`--install` 之后编辑 `~/.office-reporter.env`，把 `REPORT_TRANSCRIPT=0` 加上，再 `--install` 一次。

## 更新

```bash
# 服务器，预编译路线：开发机上 npm run build && bash deploy/pack-prebuilt.sh，传包，然后
cd /opt/habblaud-office && tar -xzf habblaud-office-prebuilt.tgz -C . && sudo bash deploy/install-server.sh --prebuilt
# 服务器，源码路线：
cd /opt/habblaud-office && git pull && sudo bash deploy/install-server.sh

# 每台设备（--install 会重启上报器）
cd habblaud && git pull && node local/reporter.mjs --install
```

数据（小人名字、统计、时间线）在数据卷里，更新和卸载都不会动它。设备上更新上报器之前先 `--status` 确认配置还在；
升级 habblaud 上游见 `local/README.md` 最后一节。

## 排错

| 现象 | 看哪里 |
|---|---|
| 安装脚本自检失败 | `docker logs habblaud-office`；4747 / 4748 端口是否被占（`ss -ltn`） |
| 页面打不开 / 502 | 容器在跑吗（`docker ps`）；1Panel 里代理地址是不是 `http://127.0.0.1:4748` |
| 登录后看不到终端 | 1Panel 的站点配置里贴了 `proxy-locations.conf` 没有；浏览器地址是不是 HTTPS |
| 设备上的小人 30 分钟后消失 | 那台设备的上报器没在跑：在那台设备上 `node local/reporter.mjs --status` |
| 上报器日志一直 `not reachable` | 域名解析、证书、密钥；服务器上 `docker logs habblaud-office \| grep -i refused` |
| 登录限速把所有人一起限了 | `docker logs habblaud-office` 里「Remote access: trusting … as proxy」那行列的地址对不对：代理的地址必须是容器看到的来源，一般是 docker 网卡的网关（脚本会自动填进 `deploy/.env` 的 `OFFICE_PROXY_IP`，改了要再跑一次安装脚本） |

## 写这套东西时验证到哪一步

**在服务器上真跑过的**（阿里云，Ubuntu，1Panel）：预编译路线 A 全程——传包、`install-server.sh --prebuilt` 选了本机已有的
`node:22.22.0-slim` 做基底（没往外拉任何镜像）、容器起来（占 24MB 内存）、脚本自检三项全过、两个端口只在 `127.0.0.1` 上。
用环境变量传密钥和密码、事后换密钥重跑，也都走过。

**在本机模拟过的**（没有 Docker）：同样的环境变量起 habblaud，前面放一个按同样规则写的模拟代理——无密钥 403、错密钥 403、对密钥 200；页面没登录 401、跳登录、错密码被拒、伪造 cookie 被拒；登录后能开终端；真实的上报器隔着代理把会话报了上去。
密码哈希那一步用 habblaud 自己的校验代码验过。

**没验证过的**：从源码构建的路线 B（服务器连不上 GitHub，没法试）；OpenResty 不是 host 网络时 `127.0.0.1:4748` 通不通
（这台是 host 网络）。哪一步对不上，以 `docker logs habblaud-office` 和 1Panel 的 OpenResty 错误日志为准。
