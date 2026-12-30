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
# 生产未启用 next/image 优化(见 next.config), standalone 里被 trace 进来的 sharp 运行时不需要, 提前移除避免打进镜像
RUN rm -rf .next/standalone/node_modules/sharp .next/standalone/node_modules/@img

# 运行时基础: 从 node:26-alpine 里裁出最小根文件系统, 只保留 node 二进制 + libstdc++/libgcc/libatomic + busybox sh
# 去掉 npm/npx/头文件/man/apk 缓存等运行时用不到的内容
FROM node:26-alpine AS runtime-base
RUN rm -rf /usr/local/lib/node_modules /usr/local/include /usr/local/share \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/nodejs /usr/local/bin/docker-entrypoint.sh \
      /usr/local/CHANGELOG.md /usr/local/LICENSE /usr/local/README.md \
      /var/cache/apk /root/.npm /root/.cache /tmp/*

# 把裁剪后的根文件系统压成单层, 基础层里已删除的文件不会残留在镜像归档里
FROM scratch AS runner
COPY --from=runtime-base / /

WORKDIR /app

ENV PATH="/usr/local/bin:${PATH}"
ENV NODE_ENV=production

COPY --chown=1000:1000 --from=builder /app/.next/standalone ./
COPY --chown=1000:1000 --from=builder /app/.next/static ./.next/static
COPY --chown=1000:1000 --from=builder /app/public ./public

# --- 商汤积分池 token 自动续期: 纯 HTTP 登录脚本 (无浏览器) ---
# standalone 未含 mysql2(Next16 打包进 server bundle), 独立脚本需显式 COPY 其完整依赖树
COPY --chown=1000:1000 --from=builder /app/node_modules/mysql2 ./node_modules/mysql2
COPY --chown=1000:1000 --from=builder /app/node_modules/aws-ssl-profiles ./node_modules/aws-ssl-profiles
COPY --chown=1000:1000 --from=builder /app/node_modules/generate-function ./node_modules/generate-function
COPY --chown=1000:1000 --from=builder /app/node_modules/iconv-lite ./node_modules/iconv-lite
COPY --chown=1000:1000 --from=builder /app/node_modules/is-property ./node_modules/is-property
COPY --chown=1000:1000 --from=builder /app/node_modules/long ./node_modules/long
COPY --chown=1000:1000 --from=builder /app/node_modules/lru.min ./node_modules/lru.min
COPY --chown=1000:1000 --from=builder /app/node_modules/safer-buffer ./node_modules/safer-buffer
COPY --chown=1000:1000 --from=builder /app/node_modules/sql-escaper ./node_modules/sql-escaper
COPY --chown=1000:1000 --from=builder /app/scripts ./scripts
# --- 结束 ---

EXPOSE 3001

ENV PORT=3001
ENV HOSTNAME="0.0.0.0"

# 以非 root 用户运行(uid/gid 1000 = node), 降低容器被攻破后的影响面
USER 1000:1000

# 每 9000s(2.5h) 纯 HTTP 登录 4 个商汤账号刷新积分池 token, 同时启动主服务
# 每次运行前截断日志, 防止 /tmp/sensenova-refresh.log 无限增长撑满容器磁盘
CMD ["sh", "-c", "(while true; do : > /tmp/sensenova-refresh.log; node scripts/sensenova-http-login.mjs >> /tmp/sensenova-refresh.log 2>&1; sleep 9000; done) & node server.js"]
