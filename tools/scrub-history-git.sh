#!/usr/bin/env bash
#
# 历史隐私清洗：把全部提交里的本机标识替换成占位符。
#
# 为什么单独做成 sh：重写历史要用 git filter-branch 的 --tree-filter，
# 那是一个由 sh 解释的字符串，在 cmd 里嵌引号几乎没法维护；真正的替换
# 逻辑在 tools/scrub-history.js 里（按字节替换，兼容 GBK 文件）。
#
# 由 push-to-github.bat 在检测到残留时调用，也可以手动跑：
#   bash tools/scrub-history-git.sh
#
# 注意：重写会改变所有提交哈希。仓库尚未公开推送时才安全；
# 已推送过的仓库要配合 --force-with-lease，并通知所有协作者重新克隆。

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

SCRUB="$ROOT/tools/scrub-history.js"
NODE="${NODE_BIN:-node}"

if ! command -v "$NODE" >/dev/null 2>&1; then
  echo "找不到 node，请先安装 Node.js 22.5 以上版本。" >&2
  exit 1
fi
[ -f "$SCRUB" ] || { echo "缺少 $SCRUB" >&2; exit 1; }

echo "[1/5] 检查当前工作树"
"$NODE" "$SCRUB" --check

echo "[2/5] 备份全部引用到 .backup/"
mkdir -p .backup
STAMP="$(date +%Y%m%d-%H%M%S)"
BUNDLE=".backup/keepwork-pre-scrub-$STAMP.bundle"
git bundle create "$BUNDLE" --all
echo "      已备份：$BUNDLE"

echo "[3/5] 逐提交重写历史（100 个提交约 1-2 分钟，请勿中断）"
FILTER_BRANCH_SQUELCH_WARNING=1 git filter-branch -f \
  --tree-filter "\"$NODE\" \"$SCRUB\" ." \
  --tag-name-filter cat -- --all

echo "[4/5] 删除备份引用并回收旧对象"
while read -r ref; do
  if [ -n "$ref" ]; then git update-ref -d "$ref"; fi
done < <(git for-each-ref --format='%(refname)' refs/original)
git reflog expire --expire=now --all
git gc --prune=now

echo "[5/5] 复查历史"
"$NODE" "$SCRUB" --history --check

echo
echo "清洗完成。旧历史仍完整保存在 $BUNDLE"
echo "确认推送无误后可删除 .backup/ 目录。"
