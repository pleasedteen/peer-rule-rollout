#!/usr/bin/env bash
# 一条本地离线命令演练：断源 → 等待(无副本) → 同伴补段(含上游挂起竞态/单赢)
# → 控制端重启续接(只补缺/坏段) → 按批逐台启用并以实际校验为准。
#
# 用法：
#   bash scripts/drill-offline.sh        # 构建 + 运行（推荐，等价 npm run drill）
#   DRILL_HANG_MS=3000 bash scripts/drill-offline.sh
#
# 全程仅访问 127.0.0.1，不依赖网络；演练自身预算 80 秒（脚本内 72s 硬看门狗）。
set -euo pipefail
cd "$(dirname "$0")/.."

echo "[drill] 1/2 构建 TypeScript（npm run build）..."
npm run build

echo "[drill] 2/2 启动真实多进程离线演练（控制端 + 上游源 + 5 节点）..."
# 兜底：若本脚本异常退出，按演练写入的 pid 文件定向清理残留进程
# （不使用 pkill 模式匹配，避免误杀命令行中恰好包含 .data/drill 字样的外层调用方）。
LOG_DIR=".data/drill/logs"
cleanup_pids() {
  for pf in "$LOG_DIR"/*.pid; do
    [[ -e "$pf" ]] || continue
    pid="$(cat "$pf" 2>/dev/null || true)"
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
    fi
  done
}
trap cleanup_pids EXIT

node dist/scripts/drill-offline.js "$@"
