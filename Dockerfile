FROM node:26-alpine AS builder

WORKDIR /app

# playwright 无生产引用, 仅 devDep; 构建时跳过其浏览器下载, 避免拖慢镜像构建
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

COPY package*.json ./
RUN npm ci

COPY . .
# 构建版本标识(由 push.sh --build-arg 注入), 供 NEXT_PUBLIC_ 内联到前端显示
ARG APP_VERSION
ARG GIT_COMMIT
ENV NEXT_PUBLIC_APP_VERSION="${APP_VERSION}-${GIT_COMMIT}"
RUN npm run build

FROM node:26-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production

COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/public ./public

# --- 商汤积分池 token 自动续期: 纯 HTTP 登录脚本 (无浏览器) ---
# standalone 未含 mysql2(Next16 打包进 server bundle), 独立脚本需显式 COPY 其完整依赖树
COPY --from=builder /app/node_modules/mysql2 ./node_modules/mysql2
COPY --from=builder /app/node_modules/aws-ssl-profiles ./node_modules/aws-ssl-profiles
COPY --from=builder /app/node_modules/generate-function ./node_modules/generate-function
COPY --from=builder /app/node_modules/iconv-lite ./node_modules/iconv-lite
COPY --from=builder /app/node_modules/is-property ./node_modules/is-property
COPY --from=builder /app/node_modules/long ./node_modules/long
COPY --from=builder /app/node_modules/lru.min ./node_modules/lru.min
COPY --from=builder /app/node_modules/named-placeholders ./node_modules/named-placeholders
COPY --from=builder /app/node_modules/safer-buffer ./node_modules/safer-buffer
COPY --from=builder /app/node_modules/sql-escaper ./node_modules/sql-escaper
COPY scripts ./scripts

# 未启用 next/image 图片优化, next.config 已源头排除; 此处再保险移除 trace 残留(若有)
RUN rm -rf /app/node_modules/sharp /app/node_modules/@img || true
# --- 结束 ---

# 授权应用目录给非 root 用户, 保证 standalone 服务/脚本可按需读写 (不改变安全边界, 进程仍以 node 运行)
RUN chown -R node:node /app

EXPOSE 3001

ENV PORT=3001
ENV HOSTNAME="0.0.0.0"

# 以非 root 用户运行, 降低容器被攻破后的影响面 (node 用户为官方镜像内置, UID 1000)
USER node

# 每 9000s(2.5h) 纯 HTTP 登录 4 个商汤账号刷新积分池 token, 同时启动主服务
# 每次运行前截断日志, 防止 /tmp/sensenova-refresh.log 无限增长撑满容器磁盘
CMD ["sh", "-c", "(while true; do : > /tmp/sensenova-refresh.log; node scripts/sensenova-http-login.mjs >> /tmp/sensenova-refresh.log 2>&1; sleep 9000; done) & node server.js"]
