#!/usr/bin/env bash
# 在开发机上打一个「预编译包」：编译好的 dist/ + package.json + deploy/ 里服务器要用的几个文件。
# 小内存的服务器上别编译（也可能连不上 GitHub 拿不到源码）：把这个包传上去，
# 用 deploy/install-server.sh --prebuilt 装。包里没有任何密钥。
#
#   npm run build && bash deploy/pack-prebuilt.sh      → 当前目录下 habblaud-office-prebuilt.tgz
#   bash deploy/pack-prebuilt.sh <输出文件>
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="${1:-$PWD/habblaud-office-prebuilt.tgz}"

[ -f "$REPO/dist/server/index.js" ] || { echo "没有 dist/：先在仓库目录里跑 npm run build" >&2; exit 1; }
for f in Dockerfile.runtime Dockerfile.runtime.dockerignore install-server.sh docker-compose.yml proxy-locations.conf.in README.md; do
  [ -f "$REPO/deploy/$f" ] || { echo "缺 deploy/$f" >&2; exit 1; }
done

COMMIT="$(git -C "$REPO" rev-parse --short HEAD 2>/dev/null || echo unknown)"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/deploy"
cp "$REPO/package.json" "$STAGE/package.json"
cp -R "$REPO/dist" "$STAGE/dist"
for f in Dockerfile.runtime Dockerfile.runtime.dockerignore install-server.sh docker-compose.yml proxy-locations.conf.in README.md; do
  cp "$REPO/deploy/$f" "$STAGE/deploy/$f"
done
chmod 755 "$STAGE/deploy/install-server.sh"
printf 'habblaud office, built from commit %s at %s\n' "$COMMIT" "$(date -u +%FT%TZ)" > "$STAGE/PREBUILT"
# Windows 的工作区里文件可能是 CRLF：包里一律 LF（服务器上的 Dockerfile、compose、nginx 配置都不认 CR）
sed -i 's/\r$//' "$STAGE/package.json" "$STAGE"/deploy/* "$STAGE/PREBUILT"

tar -czf "$OUT" -C "$STAGE" .
echo "打好包了：$OUT（$(du -h "$OUT" | cut -f1)，来自提交 $COMMIT）"
echo "传到服务器后："
echo "  mkdir -p /opt/habblaud-office && tar -xzf $(basename "$OUT") -C /opt/habblaud-office"
echo "  sudo bash /opt/habblaud-office/deploy/install-server.sh --prebuilt"
