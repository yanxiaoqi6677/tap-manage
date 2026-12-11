#!/usr/bin/env bash
# 把当前仓库推送到 GitHub。
# 用法：在项目目录下运行  bash push.sh
# 需要：① GitHub 个人访问令牌（PAT，勾选 repo 权限）
#       ② 仓库 HTTPS 地址（形如 https://github.com/<用户>/<仓库>.git）
# 令牌只用于本次推送，不会写进仓库文件，也不会残留到 git 配置。

set -e
cd "$(dirname "$0")"

read -r -p "请输入仓库 HTTPS 地址（如 https://github.com/yanxiaoqi6677/tap-manage.git）: " REPO
read -r -s -p "请输入个人访问令牌（输入时不显示）: " TOKEN
echo

if [ -z "$REPO" ] || [ -z "$TOKEN" ]; then
  echo "地址或令牌为空，已取消。"; exit 1
fi

PUSH_URL="https://oauth2:${TOKEN}@${REPO#https://}"
git remote remove origin 2>/dev/null || true
git remote add origin "$PUSH_URL"
git push -u origin master:master

# 推送后立即把 origin 的 URL 改回不含令牌的干净地址
git remote set-url origin "$REPO"

unset TOKEN PUSH_URL
echo "完成。以后可直接：git push origin master"
