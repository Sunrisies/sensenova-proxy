FROM node:26-alpine AS builder

WORKDIR /app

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
# --- 结束 ---

EXPOSE 3001

ENV PORT=3001
ENV HOSTNAME="0.0.0.0"

# 每 9000s(2.5h) 纯 HTTP 登录 4 个商汤账号刷新积分池 token, 同时启动主服务
CMD ["sh", "-c", "(while true; do node scripts/sensenova-http-login.mjs >> /tmp/sensenova-refresh.log 2>&1; sleep 9000; done) & node server.js"]
