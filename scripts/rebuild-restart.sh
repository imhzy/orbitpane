#!/usr/bin/env bash
set -euo pipefail

cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
state="$PWD/.orbitpane-restart"
if [[ "${1:-}" == "--status" && $# == 1 ]]; then
    if [[ -f "$state/restart.log" ]]; then
        tail -n 20 -- "$state/restart.log"
    else
        echo "尚无宿主机重启记录。"
    fi
    exit 0
fi
if (( $# )); then
    echo "用法: $0 [--status]" >&2
    exit 2
fi
mkdir -p -m 700 -- "$state"
exec 9>"$state/build.lock"
if ! flock -n 9; then
    echo "OrbitPane 已有构建或重启正在进行。" >&2
    exit 1
fi
# A newer build supersedes any outstanding request, even if its checks fail.
for pending in "$state"/*; do
    if [[ "${pending##*/}" =~ ^[0-9a-f]{32}$ && -d "$pending" ]]; then
        rmdir -- "$pending"
    fi
done

# Uvicorn's Linux event loop also wakes worker threads inside CLI sandboxes
# where Python's default event loop cannot signal its Unix socket pair.
python3 - discover -s backend/tests -v <<'PY'
import asyncio
import unittest

try:
    import uvloop
except ImportError:
    pass
else:
    asyncio.set_event_loop_policy(uvloop.EventLoopPolicy())
unittest.main(module=None)
PY
python3 -m compileall -q backend
stage=$(mktemp -d "$state/build.XXXXXXXX")
cleanup() {
    if [[ -d "$stage/previous" && ! -e frontend/dist ]]; then
        mv -- "$stage/previous" frontend/dist
    fi
    rm -rf -- "$stage"
}
trap cleanup EXIT
(
    cd frontend
    npm run lint
    npm run build -- --outDir "$stage/dist"
)
test -s "$stage/dist/index.html"
if [[ -e frontend/dist ]]; then
    mv -- frontend/dist "$stage/previous"
fi
mv -- "$stage/dist" frontend/dist
cleanup
trap - EXIT

ticket=${ORBITPANE_RESTART_TICKET:-}
if [[ "${ticket%/*}" == "$state" && "${ticket##*/}" =~ ^[0-9a-f]{32}$ ]]; then
    mkdir -p -m 700 -- "$ticket"
    echo "构建通过。请结束当前回复，OrbitPane 将在保存回复后重启。"
elif [[ -n "$ticket" ]]; then
    echo "当前会话的重启请求属于其他部署目录。" >&2
    exit 1
else
    exec 9>&-
    echo "构建通过，正在重启。日志位于 $state/restart.log"
    if ! python3 -m backend.app.self_restart; then
        echo "重启未完成，可用 $0 --status 查看原因。旧版 OrbitPane 首次升级可在部署机终端运行此脚本。" >&2
        exit 1
    fi
fi
