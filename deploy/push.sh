#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEPLOY_DIR="$ROOT_DIR/deploy"
CONFIG_FILE="$DEPLOY_DIR/deploy.local.env"
IMAGE_NAME="sensenova-proxy"
IMAGE_TAG="$(date +%Y%m%d%H%M%S)"
ARCHIVE="$DEPLOY_DIR/${IMAGE_NAME}-${IMAGE_TAG}.tar.gz"

if [[ ! -f "$CONFIG_FILE" ]]; then
  printf '缺少配置文件 %s。请复制 deploy.local.env.example 并填写服务器与镜像仓库配置。\n' "$CONFIG_FILE" >&2
  exit 1
fi

# shellcheck disable=SC1090
# Git Bash may read CRLF config files; strip carriage returns before sourcing.
source <(tr -d '\r' < "$CONFIG_FILE")

for name in DEPLOY_HOST DEPLOY_USER DEPLOY_PATH; do
  if [[ -z "${!name:-}" ]]; then
    printf '%s 在 %s 中缺失。\n' "$name" "$CONFIG_FILE" >&2
    exit 1
  fi
done

DEPLOY_SSH_PORT="${DEPLOY_SSH_PORT:-22}"
if [[ ! "$DEPLOY_SSH_PORT" =~ ^[0-9]+$ ]] || (( DEPLOY_SSH_PORT < 1 || DEPLOY_SSH_PORT > 65535 )); then
  printf 'DEPLOY_SSH_PORT 必须是有效端口（见 %s）。\n' "$CONFIG_FILE" >&2
  exit 1
fi

# --- 可选: 私有 registry 增量推送 (来自同一个 deploy.local.env) ---
REGISTRY_URL="${REGISTRY_URL:-}"; REGISTRY_USER="${REGISTRY_USER:-}"; REGISTRY_PASSWORD="${REGISTRY_PASSWORD:-}"
REGISTRY_NAMESPACE="${REGISTRY_NAMESPACE:-}"; REGISTRY_REPO="${REGISTRY_REPO:-$IMAGE_NAME}"
USE_REGISTRY=0
if [[ -n "$REGISTRY_URL" ]]; then
  if [[ -z "$REGISTRY_USER" || -z "$REGISTRY_PASSWORD" || -z "$REGISTRY_NAMESPACE" ]]; then
    printf 'REGISTRY_URL 已设置，但 REGISTRY_USER/REGISTRY_PASSWORD/REGISTRY_NAMESPACE 缺失（见 %s）。回退到传统 save/scp 全量推送。\n' "$CONFIG_FILE" >&2
  else
    USE_REGISTRY=1
  fi
fi

SSH_OPTIONS=(
  -p "$DEPLOY_SSH_PORT"
  -o BatchMode=yes
  -o StrictHostKeyChecking=accept-new
  -o ConnectTimeout=15
  -o ServerAliveInterval=10
  -o ServerAliveCountMax=3
)
SCP_OPTIONS=(
  -P "$DEPLOY_SSH_PORT"
  -o BatchMode=yes
  -o StrictHostKeyChecking=accept-new
  -o ConnectTimeout=15
  -o ServerAliveInterval=10
  -o ServerAliveCountMax=3
)
REMOTE="$DEPLOY_USER@$DEPLOY_HOST"
REMOTE_ARCHIVE="$DEPLOY_PATH/${IMAGE_NAME}-${IMAGE_TAG}.tar.gz"

cleanup() {
  rm -f "$ARCHIVE"
}
trap cleanup EXIT

echo "[1/7] 检查 SSH 连接与服务器前置条件 ($REMOTE:$DEPLOY_SSH_PORT)..."
ssh "${SSH_OPTIONS[@]}" "$REMOTE" "command -v docker >/dev/null && test -f '$DEPLOY_PATH/.env'"

# --- 同步 SENSENOVA_ACCOUNTS_JSON 到服务器 .env ---
# 账号必须在服务器上, 容器内的自动续期脚本才能登录 4 个商汤账号。
# 只更新这一个变量, 不改动服务器 .env 的其他行(如 MYSQL_PASSWORD/ADMIN_PASSWORD_HASH)。
LOCAL_ACCOUNTS_LINE="$(grep -E '^SENSENOVA_ACCOUNTS_JSON=' "$ROOT_DIR/.env" | head -n 1 || true)"
if [[ -z "$LOCAL_ACCOUNTS_LINE" ]]; then
  printf '[2/7] 警告: 本地 .env 缺少 SENSENOVA_ACCOUNTS_JSON，跳过同步。若服务器 .env 也缺，续期脚本将失败。\n' >&2
else
  ACCOUNTS_VALUE="${LOCAL_ACCOUNTS_LINE#SENSENOVA_ACCOUNTS_JSON=}"
  ACCOUNTS_VALUE="${ACCOUNTS_VALUE%$'\r'}"
  echo '[2/7] 同步 SENSENOVA_ACCOUNTS_JSON 到服务器 .env...'
  ssh "${SSH_OPTIONS[@]}" "$REMOTE" "grep -vE '^SENSENOVA_ACCOUNTS_JSON=' '$DEPLOY_PATH/.env' > '$DEPLOY_PATH/.env.tmp' && mv '$DEPLOY_PATH/.env.tmp' '$DEPLOY_PATH/.env'" || true
  { printf 'SENSENOVA_ACCOUNTS_JSON='; printf '%s' "$ACCOUNTS_VALUE"; printf '\n'; } | ssh "${SSH_OPTIONS[@]}" "$REMOTE" "cat >> '$DEPLOY_PATH/.env'"
  echo '[2/7] 同步完成。'
fi

echo '[3/7] 构建镜像...'
GIT_COMMIT="$(git -C "$ROOT_DIR" rev-parse --short HEAD 2>/dev/null || echo unknown)"
docker build --build-arg APP_VERSION="$IMAGE_TAG" --build-arg GIT_COMMIT="$GIT_COMMIT" -t "$IMAGE_NAME:$IMAGE_TAG" -t "$IMAGE_NAME:latest" "$ROOT_DIR"

if [[ "$USE_REGISTRY" == "1" ]]; then
  # --- registry 增量推送: 本地 push 变更层, 服务器 pull 变更层 ---
  FULL_IMAGE="$REGISTRY_URL/$REGISTRY_NAMESPACE/$REGISTRY_REPO"
  echo "[4/7] 推送镜像到镜像仓库 $FULL_IMAGE:$IMAGE_TAG ..."
  docker tag "$IMAGE_NAME:$IMAGE_TAG" "$FULL_IMAGE:$IMAGE_TAG"
  docker tag "$IMAGE_NAME:$IMAGE_TAG" "$FULL_IMAGE:latest"
  # 密码经 stdin, 不进 ps 命令行
  printf '%s' "$REGISTRY_PASSWORD" | docker login "$REGISTRY_URL" -u "$REGISTRY_USER" --password-stdin >/dev/null
  # push 进度是纯噪音, 静默; 失败时 exit code 仍由 set -e 捕获
  docker push "$FULL_IMAGE:$IMAGE_TAG" >/dev/null
  docker push "$FULL_IMAGE:latest" >/dev/null

  echo '[5/7] 服务器拉取镜像...'
  # 密码经 SSH stdin 传给远程 docker login --password-stdin, 不落本地/远程命令行
  printf '%s\n' "$REGISTRY_PASSWORD" | ssh "${SSH_OPTIONS[@]}" "$REMOTE" "docker login '$REGISTRY_URL' -u '$REGISTRY_USER' --password-stdin >/dev/null && docker pull --quiet '$FULL_IMAGE:$IMAGE_TAG'"

  echo '[6/7] 服务器重建容器...'
  ssh "${SSH_OPTIONS[@]}" "$REMOTE" "docker rm -f sensenova-proxy www_sensenova-proxy_1 >/dev/null 2>&1 || true; docker run -d --name sensenova-proxy --restart unless-stopped --network webnet --memory 512m --memory-swap 512m --env-file '$DEPLOY_PATH/.env' -p 127.0.0.1:3001:3001 '$FULL_IMAGE:$IMAGE_TAG' >/dev/null"
else
  # --- 传统 save/scp (registry 未配置时的 fallback) ---
  echo '[4/7] 导出镜像...'
  docker save "$IMAGE_NAME:$IMAGE_TAG" | gzip -9 > "$ARCHIVE"

  echo '[5/7] 上传镜像...'
  ssh "${SSH_OPTIONS[@]}" "$REMOTE" "mkdir -p '$DEPLOY_PATH'"
  scp "${SCP_OPTIONS[@]}" "$ARCHIVE" "$REMOTE:$DEPLOY_PATH/"

  echo '[6/7] 服务器加载镜像并重建容器...'
  ssh "${SSH_OPTIONS[@]}" "$REMOTE" "docker load -i '$REMOTE_ARCHIVE' >/dev/null && docker rm -f sensenova-proxy www_sensenova-proxy_1 >/dev/null 2>&1 || true; docker run -d --name sensenova-proxy --restart unless-stopped --network webnet --memory 512m --memory-swap 512m --env-file '$DEPLOY_PATH/.env' -p 127.0.0.1:3001:3001 '$IMAGE_NAME:$IMAGE_TAG' >/dev/null; rm -f '$REMOTE_ARCHIVE'"
fi

echo '[7/7] 验证容器健康...'
ssh "${SSH_OPTIONS[@]}" "$REMOTE" 'for i in $(seq 1 20); do status=$(curl -sS -o /dev/null -w "%{http_code}" --max-time 5 http://127.0.0.1:3001/api/status || true); if [ "$status" = "200" ] || [ "$status" = "401" ]; then exit 0; fi; sleep 2; done; docker ps -a --filter name=sensenova-proxy; docker logs --tail=100 sensenova-proxy; exit 1'

echo "部署完成: $IMAGE_NAME:$IMAGE_TAG（镜像仓库增量推送: $USE_REGISTRY）"
