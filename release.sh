#!/bin/sh
# 一键打包多平台发布包（POSIX sh 入口，实际逻辑在 tools/release）。
#
# 用法：
#   sh release.sh
#   sh release.sh -version 1.2.3
#   sh release.sh -out dist -version 1.2.3
set -eu

DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cd "$DIR"

exec go run ./tools/release "$@"
