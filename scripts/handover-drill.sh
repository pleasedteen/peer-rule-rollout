#!/usr/bin/env bash
# 席位交接演练的一条离线命令入口：构建（仅本地 tsc）→ 运行交接演练（loopback 真实 HTTP）。
# 等价于 `npm run handover`；自带 80 秒预算红线，失败以非 0 退出。
set -euo pipefail
cd "$(dirname "$0")/.."

npm run build
exec node dist/scripts/handover-drill.js
