#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEPLOY_DIR="$ROOT_DIR/deploy"
CONFIG_FILE="$DEPLOY_DIR/server.local.env"
IMAGE_NAME="sensenova-proxy"
IMAGE_TAG="$(date +%Y%m%d%H%M%S)"
ARCHIVE="$DEPLOY_DIR/${IMAGE_NAME}-${IMAGE_TAG}.tar.gz"

if [[ ! -f "$CONFIG_FILE" ]]; then
  printf 'Missing %s. Copy server.local.env.example and configure the server.\n' "$CONFIG_FILE" >&2
  exit 1
fi

# shellcheck disable=SC1090
# Git Bash may read CRLF config files; strip carriage returns before sourcing.
source <(tr -d '\r' < "$CONFIG_FILE")

for name in DEPLOY_HOST DEPLOY_USER DEPLOY_PATH; do
  if [[ -z "${!name:-}" ]]; then
    printf '%s is required in %s.\n' "$name" "$CONFIG_FILE" >&2
    exit 1
  fi
done

DEPLOY_SSH_PORT="${DEPLOY_SSH_PORT:-22}"
if [[ ! "$DEPLOY_SSH_PORT" =~ ^[0-9]+$ ]] || (( DEPLOY_SSH_PORT < 1 || DEPLOY_SSH_PORT > 65535 )); then
  printf 'DEPLOY_SSH_PORT must be a valid TCP port in %s.\n' "$CONFIG_FILE" >&2
  exit 1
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

echo "[1/7] Checking SSH access and server prerequisites at $REMOTE:$DEPLOY_SSH_PORT..."
ssh "${SSH_OPTIONS[@]}" "$REMOTE" "command -v docker >/dev/null && test -f '$DEPLOY_PATH/.env'"

# --- 同步 SENSENOVA_ACCOUNTS_JSON 到服务器 .env ---
# 账号必须在服务器上, 容器内的自动续期脚本才能登录 4 个商汤账号。
# 只更新这一个变量, 不改动服务器 .env 的其他行(如 MYSQL_PASSWORD/ADMIN_PASSWORD_HASH)。
LOCAL_ACCOUNTS_LINE="$(grep -E '^SENSENOVA_ACCOUNTS_JSON=' "$ROOT_DIR/.env" | head -n 1 || true)"
if [[ -z "$LOCAL_ACCOUNTS_LINE" ]]; then
  printf '[2/7] Warning: local .env has no SENSENOVA_ACCOUNTS_JSON; skipping sync. The refresh script will fail if the server .env also lacks it.\n' >&2
else
  ACCOUNTS_VALUE="${LOCAL_ACCOUNTS_LINE#SENSENOVA_ACCOUNTS_JSON=}"
  ACCOUNTS_VALUE="${ACCOUNTS_VALUE%$'\r'}"
  echo '[2/7] Syncing SENSENOVA_ACCOUNTS_JSON to server .env...'
  # 删除服务器已有旧行(无匹配则原样保留), 再把本地值追加到文件末尾。
  # 值经 stdin 传输, 不进入 SSH 命令行, 避免出现在远程 ps 输出中。
  ssh "${SSH_OPTIONS[@]}" "$REMOTE" "grep -vE '^SENSENOVA_ACCOUNTS_JSON=' '$DEPLOY_PATH/.env' > '$DEPLOY_PATH/.env.tmp' && mv '$DEPLOY_PATH/.env.tmp' '$DEPLOY_PATH/.env'" || true
  { printf 'SENSENOVA_ACCOUNTS_JSON='; printf '%s' "$ACCOUNTS_VALUE"; printf '\n'; } | ssh "${SSH_OPTIONS[@]}" "$REMOTE" "cat >> '$DEPLOY_PATH/.env'"
  echo '[2/7] Sync done.'
fi

echo '[3/7] Building image...'
GIT_COMMIT="$(git -C "$ROOT_DIR" rev-parse --short HEAD 2>/dev/null || echo unknown)"
docker build --build-arg APP_VERSION="$IMAGE_TAG" --build-arg GIT_COMMIT="$GIT_COMMIT" -t "$IMAGE_NAME:$IMAGE_TAG" -t "$IMAGE_NAME:latest" "$ROOT_DIR"

echo '[4/7] Exporting image...'
docker save "$IMAGE_NAME:$IMAGE_TAG" | gzip -9 > "$ARCHIVE"

echo '[5/7] Uploading image...'
ssh "${SSH_OPTIONS[@]}" "$REMOTE" "mkdir -p '$DEPLOY_PATH'"
scp "${SCP_OPTIONS[@]}" "$ARCHIVE" "$REMOTE:$DEPLOY_PATH/"

echo '[6/7] Loading image and recreating container...'
ssh "${SSH_OPTIONS[@]}" "$REMOTE" "docker load -i '$REMOTE_ARCHIVE' && docker rm -f sensenova-proxy www_sensenova-proxy_1 >/dev/null 2>&1 || true; docker run -d --name sensenova-proxy --restart unless-stopped --network webnet --env-file '$DEPLOY_PATH/.env' -p 127.0.0.1:3001:3001 '$IMAGE_NAME:$IMAGE_TAG'; rm -f '$REMOTE_ARCHIVE'"

echo '[7/7] Verifying container health...'
ssh "${SSH_OPTIONS[@]}" "$REMOTE" 'for i in $(seq 1 20); do status=$(curl -sS -o /dev/null -w "%{http_code}" --max-time 5 http://127.0.0.1:3001/api/status || true); if [ "$status" = "200" ] || [ "$status" = "401" ]; then exit 0; fi; sleep 2; done; docker ps -a --filter name=sensenova-proxy; docker logs --tail=100 sensenova-proxy; exit 1'

echo "Deployment complete: $IMAGE_NAME:$IMAGE_TAG"
