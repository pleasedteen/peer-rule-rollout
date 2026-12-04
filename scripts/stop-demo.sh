#!/usr/bin/env bash
# 停止 start-demo.sh 启动的全部进程
set -euo pipefail
cd "$(dirname "$0")/.."
LOGS=".data/demo/logs"
if [[ ! -d "$LOGS" ]]; then
  echo "未找到 $LOGS，演示集群似乎未启动"
  exit 0
fi
for pidfile in "$LOGS"/*.pid; do
  [[ -e "$pidfile" ]] || continue
  pid="$(cat "$pidfile")"
  if kill -0 "$pid" 2>/dev/null; then
    kill "$pid" 2>/dev/null || true
    echo "已停止 pid=$pid ($(basename "$pidfile"))"
  fi
  rm -f "$pidfile"
done
# 兜底：按命令行匹配（pid 文件丢失时）
pkill -f "dist/src/control/main.js" 2>/dev/null || true
pkill -f "dist/src/node/main.js" 2>/dev/null || true
echo "演示集群已停止（数据保留在 .data/demo/，重启 start-demo.sh 可接续）"
