#!/usr/bin/env bash
# 服务器端蓝绿零停机切换（由 deploy/push.sh 通过 ssh stdin 调用，本地不执行）
# 用法: bash remote-switch.sh <镜像> <env文件> <Caddyfile> <旧容器保留秒数>
# 原理: 两个容器槽位交替（sensenova-proxy / sensenova-proxy-b，各自固定宿主端口 3001/3002）。
#   1) 先起新槽位并健康检查；2) 写 Caddyfile（宿主机文件 + 容器内绑定文件都要写，
#      避免 sed -i 换 inode 导致容器看不到新内容）并 caddy reload（老连接不断）；
#   3) 旧容器继续保留 DRAIN 秒，让在途请求（含长流式响应）自然结束，再后台清理。
#   任一步失败都回滚，旧容器全程不受影响。
set -euo pipefail

IMAGE="$1"
ENV_FILE="$2"
CADDYFILE="${3:-/home/docker/caddy/Caddyfile}"
DRAIN_SECONDS="${4:-300}"

SLOT_A="sensenova-proxy"    # 宿主端口 3001
SLOT_B="sensenova-proxy-b"  # 宿主端口 3002
port_of() { if [ "$1" = "$SLOT_A" ]; then echo 3001; else echo 3002; fi; }

# 当前 Caddy 上游指向哪个槽位
active=$(grep -oE 'reverse_proxy sensenova-proxy(-b)?:3001' "$CADDYFILE" | head -1 | awk '{print $2}' | cut -d: -f1 || true)
if [ "$active" = "$SLOT_B" ]; then
  new="$SLOT_A"; old="$SLOT_B"
else
  new="$SLOT_B"; old="$SLOT_A"
fi
new_port=$(port_of "$new")
echo "当前上游: ${active:-未知} → 新容器: $new (127.0.0.1:$new_port)"

# 清理上次部署遗留的同名容器（旧槽位不动）
docker rm -f "$new" >/dev/null 2>&1 || true

docker run -d --name "$new" --restart unless-stopped --network webnet \
  --memory 512m --memory-swap 512m --env-file "$ENV_FILE" \
  -p "127.0.0.1:${new_port}:3001" "$IMAGE" >/dev/null

echo "等待新容器健康检查..."
ok=0
for _ in $(seq 1 30); do
  status=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:${new_port}/api/status" || true)
  if [ "$status" = "200" ] || [ "$status" = "401" ]; then ok=1; break; fi
  sleep 1
done
if [ "$ok" != "1" ]; then
  echo "新容器未通过健康检查，回滚（旧容器 $old 保持服务）" >&2
  docker logs --tail 50 "$new" >&2 || true
  docker rm -f "$new" >/dev/null 2>&1 || true
  exit 1
fi
echo "新容器健康，切换 Caddy 上游 → $new:3001"

# 生成新配置（不用 sed -i：它会换 inode，单文件 bind mount 的容器看不到）
NEWCF=$(mktemp)
sed -E "s#reverse_proxy sensenova-proxy(-b)?:3001#reverse_proxy ${new}:3001#" "$CADDYFILE" > "$NEWCF"
if ! grep -q "reverse_proxy ${new}:3001" "$NEWCF"; then
  echo "Caddyfile 未匹配到上游行，回滚" >&2
  rm -f "$NEWCF"
  docker rm -f "$new" >/dev/null 2>&1 || true
  exit 1
fi

apply_caddyfile() {
  # 原地截断写入，保持宿主机 inode；再写容器内绑定文件（两边内容一致）
  cat "$1" > "$CADDYFILE"
  docker exec -i caddy sh -c 'cat > /etc/caddy/Caddyfile' < "$1"
}
restore() {
  cp -a "${CADDYFILE}.deploy-bak" "$NEWCF" 2>/dev/null || true
  apply_caddyfile "$NEWCF"
  docker exec caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 || true
  rm -f "$NEWCF"
}

cp -a "$CADDYFILE" "${CADDYFILE}.deploy-bak"
apply_caddyfile "$NEWCF"
rm -f "$NEWCF"

if ! docker exec caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1; then
  echo "Caddyfile 校验失败，回滚" >&2
  restore
  docker rm -f "$new" >/dev/null 2>&1 || true
  exit 1
fi
if ! docker exec caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1; then
  echo "Caddy reload 失败，回滚" >&2
  restore
  docker rm -f "$new" >/dev/null 2>&1 || true
  exit 1
fi
rm -f "${CADDYFILE}.deploy-bak"

# 旧容器保留 DRAIN_SECONDS 秒，让在途流式请求自然完成，再后台清理（不阻塞本次部署）
if docker ps -q --filter "name=^/${old}\$" | grep -q .; then
  echo "旧容器 $old 保留 ${DRAIN_SECONDS}s 以排空在途请求，之后自动清理"
  nohup sh -c "sleep ${DRAIN_SECONDS}; docker rm -f '${old}' >/dev/null 2>&1 || true" >/dev/null 2>&1 &
fi
docker rm -f www_sensenova-proxy_1 >/dev/null 2>&1 || true
echo "切换完成: 活跃容器 $new (127.0.0.1:$new_port)"
