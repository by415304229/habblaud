# deploy/ — 把办公室放到服务器上

多台设备汇到一间办公室：**服务器上跑 habblaud，每台设备只跑上报器**（`local/reporter.mjs`），页面统一在
`https://office.by1994.top` 看。这个目录是服务器那一端的东西。

```
各台设备的上报器 ─┐ HTTPS + 密钥 ┌──────────────┐ 登录端口 4748 ┌──────────────┐
                  ├──────────────▶│ 1Panel 反向代理 │─────────────▶│   habblaud   │
浏览器 ───────────┘   HTTPS + 登录 │ (OpenResty)    │ 本机端口 4747 │  (容器，不对外) │
                                  └──────────────┘◀─────────────└──────────────┘
                                      只在整段 /api/external/ 前缀上校验密钥（事件、对话、消息的报到和回执、额度），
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

1. **证书先签**：网站 → 证书 → 申请证书。主域名 `office.by1994.top`；Acme 账户、密钥算法、验证方式、DNS 账户、自动续签用它给的默认值
   （已有的账户直接用；没有的话先在同一个页面建 Acme 账户和 DNS 账户）。签完列表里多一行、状态「正常」。
2. **网站 → 创建网站**：类型选「反向代理」，主域名 `office.by1994.top`，代理地址 `http://127.0.0.1:4748`，创建。
3. **这个网站 → 配置 → 配置文件**：把 `deploy/generated/proxy-locations.conf` 的全部内容贴进 `server { }` 里
   （放在 `include …/proxy/*.conf;` 那一行的前面），点「保存并重载」。
   这一段是上报器专用的规则：没有密钥一律 403；有密钥才改写 Host 转给主端口。
   贴完在服务器上核对一遍：`grep -c __TOKEN__ deploy/generated/proxy-locations.conf` 要是 0，`grep -c 'Bearer ' …` 要是 1
   ——占位符必须换成真密钥（2026-12-22 第一次部署时模板里有两处占位符，我只换成了一处，对话上传一直 403 而事件上报是好的，
   不容易发现；现在模板改成了整段 `/api/external/` 一个规则，密钥只出现一处）。
4. **这个网站 → 配置 → 基本 → HTTPS**：打开「启用 HTTPS」，「签发账户」选 Let's Encrypt 那个账户（默认选的是「存量/自签证书」，
   所以证书下拉会是空的），证书会自动选中新签的这张；「访问 HTTP 自动跳转到 HTTPS」保持选中，保存。
5. 验证（在哪台设备上都行）：

   ```bash
   curl -s -o /dev/null -w '%{http_code}\n' https://office.by1994.top/login                      # 200
   curl -s -o /dev/null -w '%{http_code}\n' https://office.by1994.top/api/snapshot                # 401（没登录）
   curl -s -o /dev/null -w '%{http_code}\n' -X POST https://office.by1994.top/api/external/events  # 403（没带密钥）
   ```

然后打开 `https://office.by1994.top`，用安装脚本打印（或 `deploy/.secrets/office-login.txt` 里）的用户名密码登录，点一个小人 → 看终端。
点一个 ZCode / dsh 的小人，输入框里打字就能给它发消息（dsh 装完上报器就行；ZCode 还要装钩子或开着转交会话，
见 `local/README.md` 的「在办公室里给 Agent 发消息」）。

注意：`http://office.by1994.top`（80 端口）在这台服务器上是 1Panel 面板自己的端口，回的是面板的「暂时无法访问」页，和站点无关；
站点只在 443 上（面板的 HTTP 端口 8080 会 301 到 HTTPS）。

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

**2026-12-22 在服务器上真跑通了整条链路**（阿里云，Ubuntu，1Panel v1.10，OpenResty 是 host 网络）：预编译路线 A——传包、
`install-server.sh --prebuilt` 用了本机已有的 `node:22.22.0-slim`（没往外拉任何镜像）、容器起来（约 24MB 内存）、脚本自检全过；
1Panel 里建站、贴规则、DNS 验证签 Let's Encrypt 证书、启用 HTTPS；公网上登录 200 / 未登录 401 / 无密钥 403 / 带密钥 200；
登录后 `/api/snapshot` 里有各设备报上来的会话和累计 token，`/api/agents/<id>/terminal` 是能读到对话的 SSE 流；
这台电脑的上报器自己连上并持续上报。之后更新了三次（换密钥、开终端、加用量），每次都是重打包、上传、重跑脚本。

**2026-12-23 加了「在办公室里给 Agent 发消息」**：`HABBLAUD_REMOTE_ALLOW` 从 `terminal` 改成 `terminal,messages`（compose 里，
重跑脚本后生效），容器环境里核对过；公网登录后 `/api/access` 的 `messages: true`；通过代理用密钥调 `/api/external/inbox`、`/inbox/ack`、
`/usage` 都通（代理规则本来就是整段前缀，没再动 1Panel）。在公网页面登录后给一个空闲的 ZCode 会话发消息，几秒后状态变成
`delivered`，会话里收到了原文；另一条在一轮结束时由钩子送进去，也是 `delivered`。顶部那张卡上 ZCode 账户有了额度窗口。
细节和每个工具怎么送在 `local/README.md`。

**路上踩过的坑**（都已修，或者写进了脚本自检）：

- compose 里漏了 `HABBLAUD_BIND`：habblaud 在容器里认为端口可能对外，终端功能整个关着，登录后看终端 403。现在脚本会自检 `terminal: true`。
- 贴进 1Panel 的规则只替换了一处 `__TOKEN__`，见上面第 3 步。
- Windows 上「停止计划任务」不结束 node 子进程：重启上报器会留下旧进程，拿着旧密钥一直发（全是 403）还重复上报。
  现在新实例启动时会请旧实例退出（`local/lib/single-instance.mjs`）。

**在本机模拟过的**（没有 Docker）：同样的环境变量起 habblaud，前面放一个按同样规则写的模拟代理——无密钥 403、错密钥 403、对密钥 200；
页面没登录 401、跳登录、错密码被拒、伪造 cookie 被拒；登录后能开终端；真实的上报器隔着代理把会话报了上去。
密码哈希那一步用 habblaud 自己的校验代码验过。

**没验证过的**：从源码构建的路线 B（服务器连不上 GitHub，没法试）；OpenResty 不是 host 网络时 `127.0.0.1:4748` 通不通。
哪一步对不上，以 `docker logs habblaud-office` 和 `/opt/1panel/apps/openresty/openresty/www/sites/office.by1994.top/log/` 为准。
