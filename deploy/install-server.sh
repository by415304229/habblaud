#!/usr/bin/env bash
# 办公室服务器一键安装（多台设备汇到一间办公室）。在服务器上、仓库目录里跑：
#
#   sudo bash deploy/install-server.sh
#
# 做的事：
#   1. 生成上报密钥和页面登录密码（deploy/.env 里已有的不动），写进 deploy/.env
#   2. 构建镜像、启动容器（只监听服务器的 127.0.0.1:4747 和 127.0.0.1:4748，都不对外）
#   3. 自己检查一遍，然后生成给 1Panel 用的反向代理配置 deploy/generated/proxy-locations.conf
# 之后剩下的是 1Panel 里点几下，见 deploy/README.md。
#
# 选项：--domain <域名>  --user <页面登录名>  --token <上报密钥>  --password <页面登录密码>
#       --prebuilt        用现成的 dist/ 构建镜像，不在服务器上装依赖和编译（小内存的服务器、连不上 GitHub 的服务器用这个；
#                         包由 deploy/pack-prebuilt.sh 在开发机上打好）
#       --node-image <镜像> 基底镜像。不给的话：服务器上已经有够新的 node 镜像（22.12 以上）就用现成的，没有才用 node:24-alpine
#       --npm-registry <npm 源>（只在从源码构建时用）
#       --uninstall（停掉并删除容器；数据卷和 deploy/.env 保留）
# 这几项也可以用环境变量给：OFFICE_DOMAIN、OFFICE_USER、OFFICE_TOKEN、OFFICE_PASSWORD（放后台跑时不用把密钥写进命令行）。
set -euo pipefail

DEPLOY="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$DEPLOY/.." && pwd)"
ENV_FILE="$DEPLOY/.env"
SECRETS_DIR="$DEPLOY/.secrets"
GENERATED="$DEPLOY/generated"
COMPOSE="$DEPLOY/docker-compose.yml"
IMAGE="habblaud-office:local"
CONTAINER="habblaud-office"
NETWORK="habblaud-office_default"
MAIN_PORT=4747
REMOTE_PORT=4748

DOMAIN="${OFFICE_DOMAIN:-office.by1994.top}"
LOGIN_USER="${OFFICE_USER:-admin}"
TOKEN="${OFFICE_TOKEN:-}"
PASSWORD="${OFFICE_PASSWORD:-}"
NPM_REGISTRY="https://registry.npmmirror.com" # 服务器在国内；在别处部署用 --npm-registry 换
PREBUILT=0
NODE_IMAGE=""
UNINSTALL=0

say() { printf '\033[1;32m[office]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[office] %s\033[0m\n' "$*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --domain) DOMAIN="$2"; shift 2 ;;
    --user) LOGIN_USER="$2"; shift 2 ;;
    --token) TOKEN="$2"; shift 2 ;;
    --password) PASSWORD="$2"; shift 2 ;;
    --prebuilt) PREBUILT=1; shift ;;
    --node-image) NODE_IMAGE="$2"; shift 2 ;;
    --npm-registry) NPM_REGISTRY="$2"; shift 2 ;;
    --uninstall) UNINSTALL=1; shift ;;
    -h|--help) sed -n '2,19p' "$0"; exit 0 ;;
    *) die "不认识的选项：$1（--help 看用法）" ;;
  esac
done

# ---------------------------------------------------------------- .env 的小工具

# 键不存在时返回空串，不算失败（脚本开着 pipefail + errexit，grep 找不到会返回非零）
env_get() { { grep -E "^$1=" "$ENV_FILE" 2>/dev/null || true; } | tail -n 1 | cut -d= -f2-; }
# 值经环境变量交给 awk：命令行上的 -v 会把反斜杠当成转义
env_set() {
  touch "$ENV_FILE"
  if grep -qE "^$1=" "$ENV_FILE"; then
    local tmp; tmp="$(mktemp)"
    K="$1" V="$2" awk 'BEGIN { k = ENVIRON["K"]; v = ENVIRON["V"] } index($0, k "=") == 1 { print k "=" v; next } { print }' "$ENV_FILE" > "$tmp"
    cat "$tmp" > "$ENV_FILE"; rm -f "$tmp"
  else
    printf '%s=%s\n' "$1" "$2" >> "$ENV_FILE"
  fi
}
env_default() { local cur; cur="$(env_get "$1")"; [ -n "$cur" ] || env_set "$1" "$2"; }

random_from() { # 长度、字符集 → 随机串（tr 被提前关掉的管道不会算失败）
  local n="$1" charset="$2" v
  v="$(head -c 400 /dev/urandom | tr -dc "$charset" | head -c "$n")" || true
  [ "${#v}" -eq "$n" ] || die "生成随机密钥失败"
  printf '%s' "$v"
}
random_token() { random_from 40 'A-Za-z0-9_-'; }
random_password() { random_from 20 'A-Za-z0-9'; }

compose() { docker compose -f "$COMPOSE" --env-file "$ENV_FILE" "$@"; }

# ---------------------------------------------------------------- 卸载

if [ "$UNINSTALL" = 1 ]; then
  compose down
  say "容器和网络已删除。数据（小人名字、统计、时间线）还在数据卷 habblaud-office_office-data 里，deploy/.env 也还在。"
  say "确定都不要了的话：docker volume rm habblaud-office_office-data && rm -f $ENV_FILE"
  exit 0
fi

# ---------------------------------------------------------------- 检查

command -v docker >/dev/null 2>&1 || die "没有 docker。1Panel → 容器 → 设置 里看它装好没有；或者先用 1Panel 的应用商店装 Docker。"
docker compose version >/dev/null 2>&1 || die "docker compose（v2）不可用。"
docker ps --format '{{.Names}}' | grep -qx "$CONTAINER" || {
  # 容器没在跑的时候，这两个端口应该是空的
  if ss -ltn 2>/dev/null | grep -qE ":($MAIN_PORT|$REMOTE_PORT)\b"; then
    die "服务器的 $MAIN_PORT 或 $REMOTE_PORT 端口已经被别的程序占了（ss -ltn 看是谁）。"
  fi
}
mkdir -p "$GENERATED" "$SECRETS_DIR"
chmod 700 "$SECRETS_DIR"

# ---------------------------------------------------------------- 1. 密钥

say "写 $ENV_FILE"
umask 077
env_default OFFICE_DOMAIN "$DOMAIN"
env_default OFFICE_USER "$LOGIN_USER"
[ -n "$TOKEN" ] && env_set OFFICE_TOKEN "$TOKEN"
env_default OFFICE_TOKEN "$(random_token)"
[ -n "$PASSWORD" ] && { env_set OFFICE_PASSWORD "$PASSWORD"; env_set OFFICE_PASSWORD_HASH ""; }
env_default OFFICE_PASSWORD "$(random_password)"
OFFICE_TOKEN="$(env_get OFFICE_TOKEN)"
OFFICE_PASSWORD="$(env_get OFFICE_PASSWORD)"
OFFICE_DOMAIN="$(env_get OFFICE_DOMAIN)"
OFFICE_USER="$(env_get OFFICE_USER)"
# 这几个值会原样进 docker compose 的 .env 和 nginx 的配置：只能用这些字符
case "$OFFICE_TOKEN" in *[!A-Za-z0-9_-]*|'') die "上报密钥只能用字母、数字、_ 和 -（现在的是 --token 给的，或 deploy/.env 里已有的 OFFICE_TOKEN）" ;; esac
case "$OFFICE_DOMAIN" in *[!A-Za-z0-9.-]*|'') die "域名里有意外的字符：$OFFICE_DOMAIN" ;; esac
case "$OFFICE_USER" in *[!A-Za-z0-9_.-]*|'') die "登录名只能用字母、数字、_ . -：$OFFICE_USER" ;; esac
case "$OFFICE_PASSWORD" in *[!A-Za-z0-9_-]*|'') die "页面密码只能用字母、数字、_ 和 -：$OFFICE_PASSWORD" ;; esac

# ---------------------------------------------------------------- 2. 镜像

[ "$PREBUILT" = 1 ] || env_default NPM_REGISTRY "$NPM_REGISTRY"

# 基底镜像：给了就用给的；服务器上已经有够新的 node 镜像（22.12 以上）就用现成的，不用往外拉；都没有才用 node:24-alpine
node_is_new_enough() {
  local v
  v="$(docker run --rm --entrypoint node "$1" -v 2>/dev/null | tr -d 'v\r' || true)"
  [[ "$v" =~ ^([0-9]+)\.([0-9]+) ]] || return 1
  [ "${BASH_REMATCH[1]}" -gt 22 ] || { [ "${BASH_REMATCH[1]}" -eq 22 ] && [ "${BASH_REMATCH[2]}" -ge 12 ]; }
}
if [ -z "$NODE_IMAGE" ]; then
  CANDIDATES="$(docker images --format '{{.Repository}}:{{.Tag}}' | grep -E '(^|/)node:2[2-9]([.-]|$)' | sort -Vr || true)"
  for cand in $CANDIDATES; do
    if node_is_new_enough "$cand"; then NODE_IMAGE="$cand"; break; fi
  done
  [ -n "$NODE_IMAGE" ] || NODE_IMAGE="node:24-alpine"
fi

if [ "$PREBUILT" = 1 ]; then
  [ -f "$REPO/dist/server/index.js" ] || die "这是预编译模式，但 $REPO/dist/server/index.js 不在。要么先用 deploy/pack-prebuilt.sh 打包再传上来，要么不带 --prebuilt 从源码构建。"
  env_set OFFICE_DOCKERFILE "deploy/Dockerfile.runtime"
  say "用预编译产物构建镜像（基底 $NODE_IMAGE；不装依赖、不编译）"
  docker build -f "$DEPLOY/Dockerfile.runtime" --build-arg "NODE_IMAGE=$NODE_IMAGE" -t "$IMAGE" "$REPO"
else
  env_set OFFICE_DOCKERFILE "deploy/Dockerfile"
  say "从源码构建镜像（要装依赖和编译，几分钟；基底 $NODE_IMAGE，npm 源 $(env_get NPM_REGISTRY)）"
  # 这一步不走 compose：compose 文件里有几个变量（密码哈希）要等镜像建好才算得出来
  docker build -f "$DEPLOY/Dockerfile" --build-arg "NODE_IMAGE=$NODE_IMAGE" --build-arg "NPM_REGISTRY=$(env_get NPM_REGISTRY)" -t "$IMAGE" "$REPO"
fi

if [ -z "$(env_get OFFICE_PASSWORD_HASH)" ]; then
  say "算页面密码的哈希（和 habblaud 自己的 remote:setup 同一种 scrypt）"
  # 密码从标准输入进去，不出现在命令行里
  HASH="$(printf '%s' "$OFFICE_PASSWORD" | docker run -i --rm --entrypoint node "$IMAGE" -e '
    const { randomBytes, scryptSync } = require("node:crypto");
    let pw = "";
    process.stdin.on("data", (d) => (pw += d)).on("end", () => {
      const salt = randomBytes(16);
      const hash = scryptSync(pw.normalize("NFC"), salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 256 * 2 ** 15 * 8 });
      process.stdout.write(`scrypt:15:8:1:${salt.toString("base64url")}:${hash.toString("base64url")}`);
    });')" || die "算密码哈希失败"
  [ -n "$HASH" ] || die "算出来的密码哈希是空的"
  env_set OFFICE_PASSWORD_HASH "$HASH"
fi

# ---------------------------------------------------------------- 3. 启动

say "启动容器（第一次）"
compose up -d --no-build

# 反向代理转过来的连接，在容器看来源是 docker 网卡的网关地址：把它加进信任列表（登录限速才按真实客户地址算）
GATEWAY="$(docker network inspect "$NETWORK" --format '{{(index .IPAM.Config 0).Gateway}}' 2>/dev/null || true)"
WANT_TRUST="${GATEWAY:+$GATEWAY,}127.0.0.1"
if [ "$(env_get OFFICE_PROXY_IP)" != "$WANT_TRUST" ]; then
  env_set OFFICE_PROXY_IP "$WANT_TRUST"
  say "信任的反向代理地址：$WANT_TRUST —— 重建容器让它生效"
  compose up -d --no-build
fi

say "等它起来"
for _ in $(seq 1 60); do
  if curl -fsS -m 2 "http://127.0.0.1:$MAIN_PORT/api/health" >/dev/null 2>&1; then break; fi
  sleep 1
done
curl -fsS -m 2 "http://127.0.0.1:$MAIN_PORT/api/health" >/dev/null 2>&1 || {
  docker logs --tail 30 "$CONTAINER" >&2 || true
  die "容器起来了但 $MAIN_PORT 端口没有应答。"
}
# 终端（看对话）只有 habblaud 确信端口没对外时才开：compose 里漏了 HABBLAUD_BIND 就会是 false，登录后看终端会 403
curl -fsS -m 2 "http://127.0.0.1:$MAIN_PORT/api/health" | grep -q '"terminal":true' || {
  die "终端功能没开（健康信息里 terminal 不是 true）：habblaud 认为端口可能对外。检查 compose 里的 HABBLAUD_BIND，看 docker logs $CONTAINER"
}

# ---------------------------------------------------------------- 自检（模拟反向代理会做的事）

code() { curl -s -o /dev/null -m 5 -w '%{http_code}' "$@"; }
c="$(code -X POST -H 'Host: 127.0.0.1:4747' -H 'content-type: application/json' \
  -d '{"tool":"selftest","session":"install","event":"start","cwd":"C:/Devices/selftest"}' \
  "http://127.0.0.1:$MAIN_PORT/api/external/events")"
[ "$c" = 200 ] || die "上报接口自检失败：Host 改写成本机地址后应返回 200，得到 $c。看 docker logs $CONTAINER"
curl -s -o /dev/null -m 5 -X POST -H 'Host: 127.0.0.1:4747' -H 'content-type: application/json' \
  -d '{"tool":"selftest","session":"install","event":"end"}' "http://127.0.0.1:$MAIN_PORT/api/external/events"
c="$(code -H "Host: $OFFICE_DOMAIN" "http://127.0.0.1:$REMOTE_PORT/api/snapshot")"
[ "$c" = 401 ] || die "页面接口自检失败：没登录应返回 401，得到 $c。看 docker logs $CONTAINER"
c="$(code -H "Host: $OFFICE_DOMAIN" "http://127.0.0.1:$REMOTE_PORT/login")"
[ "$c" = 200 ] || die "登录页自检失败：应返回 200，得到 $c。"
docker logs "$CONTAINER" 2>&1 | grep -i 'remote access' | tail -n 2 | sed 's/^/  /' || true

# ---------------------------------------------------------------- 4. 给 1Panel 的配置

conf="$(cat "$DEPLOY/proxy-locations.conf.in")"
conf="${conf//__TOKEN__/$OFFICE_TOKEN}"
printf '%s\n' "$conf" > "$GENERATED/proxy-locations.conf"
chmod 600 "$GENERATED/proxy-locations.conf"
cat > "$SECRETS_DIR/office-login.txt" <<EOF
办公室页面登录
地址：https://$OFFICE_DOMAIN
用户：$OFFICE_USER
密码：$OFFICE_PASSWORD
EOF
chmod 600 "$SECRETS_DIR/office-login.txt"

umask 022
say "装好了：容器在跑，只监听服务器的 127.0.0.1:$MAIN_PORT 和 127.0.0.1:$REMOTE_PORT"
echo
echo "页面登录   用户 $OFFICE_USER   密码 $OFFICE_PASSWORD   （也存在 deploy/.secrets/office-login.txt）"
echo "上报密钥   $OFFICE_TOKEN"
echo "           每台设备装上报器时要用：node local/reporter.mjs --install --url https://$OFFICE_DOMAIN --token <密钥>"
echo
echo "接下来在 1Panel 里（详见 deploy/README.md）："
echo "  1. 网站 → 创建网站 → 类型选「反向代理」，主域名 $OFFICE_DOMAIN，代理地址 http://127.0.0.1:$REMOTE_PORT"
echo "  2. 这个网站 → 配置文件：把 $GENERATED/proxy-locations.conf 的内容贴进 server { } 里"
echo "  3. 这个网站 → HTTPS：申请证书，开启强制 HTTPS"
echo "  4. 域名 $OFFICE_DOMAIN 解析到这台服务器（安全组放行 80 和 443）"
