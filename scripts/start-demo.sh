#!/usr/bin/env bash
# 手动启动本地发布中间件演示集群：1 个控制端 + 5 个节点（c1-c3 当前批，l1-l2 后批）
# 数据与日志都落在 .data/demo/ 下；重启脚本会复用同一数据目录，可验证续接。
set -euo pipefail
cd "$(dirname "$0")/.."

npm run build >/dev/null

DATA=".data/demo"
LOGS="$DATA/logs"
mkdir -p "$LOGS"

CONTROL_PORT="${CONTROL_PORT:-8787}"
CONTROL_URL="http://127.0.0.1:${CONTROL_PORT}"

if [[ -f "$LOGS/control.pid" ]] && kill -0 "$(cat "$LOGS/control.pid")" 2>/dev/null; then
  echo "控制端已在运行 (pid=$(cat "$LOGS/control.pid"))，先执行 scripts/stop-demo.sh"
  exit 1
fi

node dist/src/control/main.js --data-dir "$DATA/control" --port "$CONTROL_PORT" >"$LOGS/control.log" 2>&1 &
echo $! >"$LOGS/control.pid"
echo "控制端启动: $CONTROL_URL (log=$LOGS/control.log)"

start_node() {
  local id="$1" port="$2"
  node dist/src/node/main.js --id "$id" --port "$port" \
    --data-dir "$DATA/nodes/$id" --control-url "$CONTROL_URL" >"$LOGS/$id.log" 2>&1 &
  echo $! >"$LOGS/$id.pid"
  echo "节点 $id 启动: http://127.0.0.1:$port (log=$LOGS/$id.log)"
}

start_node c1 9101
start_node c2 9102
start_node c3 9103
start_node l1 9104
start_node l2 9105

sleep 1
echo
echo "集群已启动。常用命令："
echo "  npm run submit:example                 # 提交等长两段演示包并让节点收包"
echo "  curl -s $CONTROL_URL/api/nodes         # 查看注册节点"
echo "  bash scripts/stop-demo.sh              # 停止全部进程"
echo "  tail -f $LOGS/control.log $LOGS/c1.log # 查看日志"
