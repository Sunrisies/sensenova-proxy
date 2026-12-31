# SenseNova Proxy

商汤 SenseNova 大模型的自动故障转移代理，支持多端点路由、配额管理、积分统计与 Web 管理后台。

## 功能

- **API 代理**：转发 `/v1/` 路径的请求，兼容 OpenAI 接口格式（流式/非流式）
- **多端点路由与故障转移**：按优先级 + 权重分摊流量；会话亲和（同一会话/前缀固定同一账号吃缓存）；429 自动冷却 60 秒、500 自动摘除；同一域名的端点网络失败时快速跳过；全部端点 429 时返回 `429 + Retry-After`
- **健康检查**：服务启动后每 30 秒探测端点 `/models`（2xx/429 视为健康），自动恢复被标记的端点
- **虚拟代理 Key**：后台创建/编辑/删除，支持模型白名单、端点组、每模型最大并发；兼容旧的 `PROXY_API_KEYS`
- **配额管理**：OAuth 2.0 自动刷新 Token，实时查询各账号积分池（5 小时 / 7 天窗口）剩余额度
- **积分统计**：按商汤 Token Plan 账单实测费率计算每次请求消耗的积分；后台每 6 小时从 `usage-records` 自动校准各模型费率
- **用量统计**：按端点/模型统计请求量、Token、积分与每积分 Token，支持全部历史
- **实时日志**：SSE 推送请求日志；记录调用者 IP/User-Agent/Referer/Origin、积分消耗、可开关的请求正文采集
- **测试与基准**：单模型测试、批量基准测试与排行
- **Web 管理后台**：仪表盘、用量统计、模型积分比、端点管理、代理 Key、测试、实时日志
- **登录认证**：Admin 登录保护后台，代理 Key 保护代理接口

## 技术栈

| 层 | 技术 |
|---|------|
| 框架 | Next.js 16 (App Router), React 19 |
| 数据库 | MySQL 8 (mysql2) |
| UI | Tailwind CSS 4, base-ui, Lucide Icons, Sonner, Recharts |
| 测试 | Playwright (e2e) |
| 部署 | Docker / Docker Compose (Next.js standalone output) + `deploy/push.sh` |

## 快速开始

### 1. 配置环境变量

```bash
cp .env.example .env
```

| 变量 | 用途 | 必填 |
|------|------|------|
| `TOKEN_ENCRYPTION_KEY` | OAuth 凭证加密密钥（SHA-256 派生），丢失后已存凭证不可读 | 是 |
| `ADMIN_USERNAME` | 后台登录用户名 | 是 |
| `ADMIN_PASSWORD_HASH` | 后台登录密码的 scrypt 哈希（`scrypt:盐:哈希` 格式） | 是 |
| `ADMIN_SESSION_SECRET` | 管理会话 HMAC 签名密钥，建议独立于 `TOKEN_ENCRYPTION_KEY` | 建议 |
| `PROXY_API_KEYS` | 旧版代理接口 Bearer Token，逗号分隔（后台代理 Key 为可选替代） | 建议 |
| `MYSQL_HOST` / `MYSQL_PORT` / `MYSQL_DATABASE` / `MYSQL_USER` / `MYSQL_PASSWORD` / `MYSQL_SSL` | MySQL 连接 | 是 |
| `PORT` | 服务端口，默认 `3001` | 否 |
| `PROXY_REQUEST_TIMEOUT_MS` | 上游请求超时，默认 `120000` | 否 |
| `SENSENOVA_ACCOUNTS_JSON` | 商汤控制台账号（用于自动续期积分池 token 脚本） | 否 |
| `LOG_CAPTURE_BODY` | 强制开启/关闭请求正文采集（不设则由后台 `/logs` 开关控制） | 否 |
| `BODY_RETENTION_DAYS` | 请求正文保留天数，默认 `7` | 否 |
| `BODY_CAPTURE_LIMIT_BYTES` | 单条正文采集上限，默认 4 MiB（硬上限 16 MiB） | 否 |

生成随机密钥：

```bash
openssl rand -hex 32
```

### 2. 本地开发

```bash
npm install
npm run dev
```

浏览器打开 `http://localhost:3000`（或 `PORT` 指定端口），使用 `ADMIN_USERNAME` / `ADMIN_PASSWORD` 登录。

### 3. Docker 部署

```bash
docker compose up -d
```

数据持久化在外部 MySQL 数据库（由 `MYSQL_*` 环境变量连接）。

### 4. 一键发布（`deploy/push.sh`）

```bash
cp deploy/deploy.local.env.example deploy/deploy.local.env  # 填写服务器与镜像仓库配置
npm run deploy                                              # = bash deploy/push.sh
```

- 配置了 `REGISTRY_*` 时：本地构建镜像 → 增量推送到镜像仓库 → 服务器拉取；
- 未配置 `REGISTRY_*` 时：回退到 `docker save` + `scp` 全量上传；
- **零停机蓝绿切换**（`deploy/remote-switch.sh`）：两个容器槽位 `sensenova-proxy` / `sensenova-proxy-b` 交替使用（宿主端口 3001 / 3002）。先启动新槽位并做健康检查，再修改 Caddyfile 上游并 `caddy reload`，旧槽位继续保留（默认 300s，可用 `DRAIN_TIMEOUT` 调整）让在途请求（含流式响应）自然结束后再后台清理；任一步失败都会回滚，旧容器全程不受影响；
- 自动同步 `SENSENOVA_ACCOUNTS_JSON` 到服务器 `.env`，切换后通过公网入口做健康验证。

## 使用

### 代理 API

配置端点后，代理转发 `/v1/` 下的请求。客户端需在 `Authorization` 头中传入代理 Key：

- 在后台「代理 Key」页面创建的虚拟 Key（推荐，可限制允许模型/端点组/并发）；
- 或 `.env` 中 `PROXY_API_KEYS` 的旧版 Token。

```bash
curl -X POST http://localhost:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer your-proxy-api-key" \
  -d '{"model":"sensenova-6.9-flash","messages":[{"role":"user","content":"Hello"}]}'
```

**会话亲和（缓存粘性）**：同一会话/前缀会优先固定到同一上游账号以命中隐式前缀缓存。识别顺序：请求体 `prompt_cache_key` → 请求头 `x-affinity-key` / `x-session-id` / `x-conversation-id` → 请求体 `user` → 「模型 + 前两条消息」哈希。不同会话仍按权重分散到各账号；粘性端点失败时自动切换并改绑。亲和表 TTL 默认 30 分钟（`PROXY_AFFINITY_TTL_MS`）。

**错误语义**：上游全部 429 时返回 `429`（`Retry-After: 60`）；全部端点失败返回 `503`；请求体长度与 `Content-Length` 不符返回 `400`。

### 管理后台页面

| 页面 | 路径 | 功能 |
|------|------|------|
| 仪表盘 | `/` | 端点健康状态、配额/积分池概览、模型趋势图，每 60 秒自动刷新 |
| 用量统计 | `/stats` | 按时间/端点/模型查看请求量、Token、积分、每积分 Token |
| 模型积分比 | `/rates` | 各模型积分费率、1 积分约多少 Token、相对倍率、近 30 天实际值，可立即校准 |
| 端点管理 | `/endpoints` | 端点增删改、配额授权、模型测试、基准测试 |
| 代理 Key | `/keys` | 虚拟代理 Key 创建/编辑/删除、模型白名单、并发限制 |
| 测试 | `/test` | 单模型测试与批量基准测试排行 |
| 实时日志 | `/logs` | SSE 实时日志、分页、调用者信息、积分、正文查看、正文采集开关 |
| 登录 | `/login` | Admin 登录 |

### 管理 API

| 方法 | 路径 | 功能 |
|------|------|------|
| `POST` | `/api/auth/login` | 登录，成功后设置 HTTP-only Cookie（有效期 8 小时） |
| `POST` | `/api/auth/logout` | 登出 |
| `GET` | `/api/status` | 端点健康状态概览 |
| `GET` | `/api/health` | 健康检查（公开） |
| `GET/POST` | `/api/endpoints` | 端点列表 / 新增 |
| `GET/PUT/DELETE` | `/api/endpoints/[id]` | 端点详情 / 更新 / 删除 |
| `PUT/DELETE` | `/api/endpoints/[id]/authorization` | 配置 / 清除 OAuth 配额授权 |
| `GET` | `/api/endpoints/[id]/models` | 端点模型列表 |
| `GET/POST` | `/api/endpoints/[id]/test` | 测试端点（GET 返回 405 提示，使用 POST） |
| `POST` | `/api/endpoints/[id]/benchmark` | 批量基准测试（支持 NDJSON 流式进度） |
| `GET/POST` | `/api/proxy-keys` | 代理 Key 列表 / 创建 |
| `PUT/DELETE` | `/api/proxy-keys/[id]` | 编辑 / 删除代理 Key |
| `GET/POST` | `/api/proxy-keys/[id]/secret` | 获取代理 Key 明文（查看/复制）；POST 重新生成密钥（旧版本创建的 Key 无法找回明文时使用） |
| `GET` | `/api/proxy-keys/models` | 按端点组读取可用模型 |
| `GET` | `/api/usages` | 各端点配额池使用情况 |
| `GET` | `/api/rates` | 各模型积分费率、来源、校准时间 |
| `POST` | `/api/rates/calibrate` | 立即从商汤账单校准积分费率 |
| `GET` | `/api/stats` | 请求/Token/积分统计（支持 range、endpoint_id、model 筛选） |
| `GET` | `/api/stats/trends` | 按模型趋势数据 |
| `GET/POST` | `/api/logs` | 请求日志（分页）/ 写入日志 |
| `GET` | `/api/logs/[id]/body` | 查看采集的请求正文 |
| `GET` | `/api/logs/stream` | SSE 实时日志流 |
| `GET/PUT` | `/api/settings/capture` | 请求正文采集开关 |
| `POST` | `/api/models` | 用给定 URL/Key 读取上游模型列表 |

## 认证机制

- **管理后台**：HMAC-SHA-256 签名的 HTTP-only Cookie，有效期 8 小时。未登录请求 `/api/` 返回 401，其他页面重定向到 `/login`。
- **代理接口**：`Authorization: Bearer <key>`；优先匹配数据库中的虚拟代理 Key（可限制允许模型、端点组、每模型并发），也兼容 `PROXY_API_KEYS` 环境变量。`/v1/` 不经过 Next 中间件（避免请求体被中间件缓冲/截断），鉴权在代理路由内完成。

## 积分与费率

- 积分按商汤 Token Plan 账单口径计算：`(输入 Token − 缓存 Token) × 未缓存输入费率 + 缓存 Token × 缓存命中费率 + 输出 Token × 输出费率`。
- 费率由后台每 6 小时（启动 20 秒后首次）从商汤 `tokenplan/usage-records` 逐笔账单自动反推并存入 `app_meta`，也可在 `/rates` 页点「立即校准」手动触发；暂无样本的模型按 `sensenova-6.9-flash` 费率估算。
- 历史日志的积分在功能上线时已按同一公式回填。

## 测试

```bash
npm run lint
npm run typecheck   # = npx tsc --noEmit
npm run build
npm run test:e2e    # Playwright e2e（e2e/ 目录）
```

以上命令在 GitHub Actions 中自动执行：`.github/workflows/ci.yml` 会在每个 PR 以及 push 到 `main`/`master` 时运行 lint、typecheck、build 和 Playwright e2e（e2e 使用不可达的 MySQL 端口，不依赖真实数据库）。CI 失败时会上传 `test-results/` 便于排查。

## CI 与发布产物

`.github/workflows/release.yml` 参照 `git-repo-scanner` 的发布流程，但产物是本项目的 Docker 镜像：

- **触发**：`main`/`master` 上的 CI 成功后自动发布；也可手动推送 `v<时间戳>` 标签，或在 Actions 页手动触发演练（只构建并上传 artifacts，不发布、不打标签）。
- **版本号**：沿用 `deploy/push.sh` 的时间戳方案，`v<UTC 时间戳>`（如 `v20261229134444`），每次发布天然是新版本；同一提交已有标签时跳过，防止重复发布。
- **构建**：在 GitHub runner 上 `docker build`（注入 `APP_VERSION`/`GIT_COMMIT`），导出 `sensenova-proxy-<版本>-linux-amd64.tar.zst` 并生成 `.sha256` 校验和与 `release-info.txt`。镜像运行时基于 `node:26-alpine` 裁剪（只保留 node 二进制与 libstdc++/libgcc/libatomic，不含 npm/头文件/apk 缓存，并移除 standalone 中被 trace 的 sharp），压缩镜像约 62 MB；归档用 zstd -19 压缩约 41 MB，服务器上 `docker load -i <归档>` 直接加载（Docker 23+ 原生支持 zstd，旧版本用 `zstd -d <归档> -c | docker load`）。
- **发布**：创建并推送标签，发布 GitHub Release，附带镜像归档、校验和与部署说明。

发布产物只是归档，**不会自动部署到服务器**；部署仍由本机执行 `deploy/push.sh`（服务器凭据不进入 GitHub）。

## 项目结构

```
├── src/
│   ├── app/
│   │   ├── page.tsx                   # 仪表盘
│   │   ├── stats/page.tsx             # 用量统计
│   │   ├── rates/page.tsx             # 模型积分比
│   │   ├── endpoints/page.tsx         # 端点管理
│   │   ├── keys/page.tsx              # 代理 Key
│   │   ├── test/page.tsx              # 测试与基准
│   │   ├── logs/page.tsx              # 实时日志
│   │   ├── login/page.tsx             # 登录页
│   │   ├── api/                       # 管理 API
│   │   └── v1/[...path]/route.ts      # 代理入口
│   ├── lib/
│   │   ├── auth.ts                    # HMAC 会话 + 认证
│   │   ├── proxy.ts                   # 代理核心（路由/故障转移/会话亲和/SSE）
│   │   ├── proxy-access.ts            # 代理 Key 哈希/并发槽位
│   │   ├── db.ts                      # MySQL 数据层（request_logs/usage_daily 等）
│   │   ├── health.ts                  # 健康检查
│   │   ├── quota.ts                   # 配额管理 / OAuth 刷新 / usage-records
│   │   ├── credits.ts                 # 积分费率与计算
│   │   ├── credit-calibration.ts      # 积分费率自动校准
│   │   ├── capture.ts                 # 请求正文采集
│   │   ├── model-availability.ts      # 上游不支持模型过滤
│   │   ├── benchmark.ts               # 基准测试统计
│   │   ├── tokens.ts                  # Token 估算
│   │   ├── crypto.ts                  # AES-256-GCM 加解密
│   │   └── validateUrl.ts             # 端点 URL 校验
│   ├── instrumentation.ts             # 服务启动钩子（启动健康检查）
│   └── proxy.ts                       # 路由守卫（Next 中间件，/v1 除外）
├── scripts/
│   └── sensenova-http-login.mjs       # 商汤账号纯 HTTP 登录 / token 续期
├── deploy/
│   ├── push.sh                        # 构建 + 推送 + 远程部署脚本
│   └── deploy.local.env.example       # 部署配置模板
├── e2e/                               # Playwright e2e 用例
├── .github/workflows/
│   ├── ci.yml                          # lint / typecheck / build / e2e
│   └── release.yml                     # 时间戳版本 + GitHub Release 镜像产物
├── Dockerfile
├── docker-compose.yml
└── .env.example
```

## 许可证

Private
