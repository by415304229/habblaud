# syntax=docker/dockerfile:1
#
# 办公室服务器的镜像。和仓库自带的 Dockerfile 是同样的两段（编译 → 只带 dist/ 的运行时），只有两处不同：
#   - npm 的源可以用 NPM_REGISTRY 换（国内服务器拉官方源很慢）；
#   - 基底镜像按 tag 取（镜像加速用得上），不钉 digest。
# 构建上下文是仓库根目录，用的是根目录的 .dockerignore：
#   docker compose -f deploy/docker-compose.yml --env-file deploy/.env build
ARG NODE_IMAGE=node:24-alpine

# ---- 第一段：编译客户端（Vite）和服务器，产出 dist/
FROM ${NODE_IMAGE} AS builder
ARG NPM_REGISTRY=https://registry.npmjs.org
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund --registry=$NPM_REGISTRY
COPY . .
RUN npm run build

# ---- 第二段：运行时。服务器没有运行时依赖（只用 node:*），有 dist/ 和 package.json 就够
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    HABBLAUD_HOST=0.0.0.0 \
    HABBLAUD_PORT=4747 \
    HABBLAUD_IN_DOCKER=1 \
    HABBLAUD_DATA_DIR=/data
WORKDIR /app
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/dist ./dist
# 状态（小人名字、统计、时间线）都在 /data；挂上卷后第一次由 node 用户写入
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 4747 4748
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4747/api/health',{signal:AbortSignal.timeout(4000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/server/index.js"]
