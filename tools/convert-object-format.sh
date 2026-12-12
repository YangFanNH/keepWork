#!/usr/bin/env bash
#
# 把仓库的对象格式在 SHA-1 / SHA-256 之间转换，保留全部提交与标签。
#
# 什么时候用：远程仓库的对象格式在 GitHub 建仓时就定了、不可更改，本地与远程
# 不一致时 git 只报 "the receiving end does not support this repository's hash
# algorithm"，看不出是格式问题。tools/check-push-format.js 会检出这种情况。
#
# 实现：git 不支持跨格式 fetch/push，但可以 fast-export 出内容流再 fast-import
# 到新仓库——对象会按目标格式重新哈希，提交、作者、时间、标签消息全部保留。
#
# 用法：
#   bash tools/convert-object-format.sh sha256
#   bash tools/convert-object-format.sh sha1
#
# 注意：转换后所有提交哈希都会变。本地 .git 会先备份到 .backup/。

set -euo pipefail

TARGET="${1:-}"
case "$TARGET" in
  sha1|sha256) ;;
  *)
    echo "用法: bash tools/convert-object-format.sh <sha1|sha256>" >&2
    exit 2
    ;;
esac

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

CUR="$(git rev-parse --show-object-format)"
if [ "$CUR" = "$TARGET" ]; then
  echo "当前已是 $TARGET，无需转换。"
  exit 0
fi

if [ -n "$(git status --porcelain)" ]; then
  echo "工作树有未提交改动，先 git commit 再转换。" >&2
  exit 1
fi

mkdir -p .backup
STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP=".backup/git-$CUR-$STAMP"

echo "[1/5] 备份当前 .git 到 $BACKUP"
cp -r .git "$BACKUP"

EXPORT="$(mktemp)"
trap 'rm -f "$EXPORT"' EXIT

echo "[2/5] 导出全部引用"
git fast-export --all --signed-tags=strip > "$EXPORT"

HOOKS_PATH="$(git config --get core.hooksPath || true)"
USER_NAME="$(git config --get user.name || true)"
USER_EMAIL="$(git config --get user.email || true)"
REMOTE_URL="$(git remote get-url origin 2>/dev/null || true)"

echo "[3/5] 以 $TARGET 重建仓库"
rm -rf .git
git init --object-format="$TARGET" -b main . >/dev/null
git fast-import --quiet < "$EXPORT"
git symbolic-ref HEAD refs/heads/main
git checkout -f main >/dev/null 2>&1

echo "[4/5] 恢复配置（hooks / user / remote）"
if [ -n "$HOOKS_PATH" ]; then git config core.hooksPath "$HOOKS_PATH"; fi
if [ -n "$USER_NAME" ]; then git config user.name "$USER_NAME"; fi
if [ -n "$USER_EMAIL" ]; then git config user.email "$USER_EMAIL"; fi
if [ -n "$REMOTE_URL" ]; then git remote add origin "$REMOTE_URL"; fi

echo "[5/5] 校验"
echo "     对象格式 $(git rev-parse --show-object-format)"
echo "     提交数   $(git rev-list --all --count)"
echo "     标签     $(git tag | tr '\n' ' ')"
if [ -z "$(git status --porcelain)" ]; then
  echo "     工作树   干净"
else
  echo "     工作树   有差异，请检查"
fi
echo
echo "转换完成，旧的 .git 在 $BACKUP（确认无误后可删除）"
