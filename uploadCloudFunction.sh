#!/usr/bin/env bash
# 逐个部署 cloudfunctions/ 下的云函数（云开发 CLI）
# 用法: ./uploadCloudFunction.sh <cloudfunctions目录> <envId>
#
# ⚠️ 运行时是 Nodejs16.13（已 EOL）。它现在还活着，靠的是每个云函数 package.json 里
#    钉死的 "sax": "1.8.1" —— sax 2.x 要求 node>=22，在 16 上冷启动加载失败，
#    函数会报 145 code exit unexpected。细节见 CLAUDE.md「云函数依赖冻结」一节。
#    要升 Node 18/20/22 必须删函数重建（SCF 不允许事后改 runtime），
#    重建前先把控制台里的 ADMIN_PASSWORD / TOKEN_SECRET 环境变量抄下来。
#
# ⚠️ 部署必须带「云端安装依赖」，否则线上没有 node_modules，症状同样是 145。
#    DevTools 里的等价操作：右键函数目录 → 上传并部署：云端安装依赖。
set -euo pipefail

functionsDir="${1:-cloudfunctions}"
envId="${2:-}"

if [ -z "$envId" ]; then
  echo "用法: $0 <cloudfunctions目录> <envId>"
  exit 1
fi

installPath=$(command -v cloud || echo "")
if [ -z "$installPath" ]; then
  echo "未找到 cloud CLI，请先执行: npm i -g @cloudbase/cli"
  exit 1
fi

for fn in "$functionsDir"/*/; do
  name=$(basename "$fn")
  echo "==> 部署 $name"
  cloud functions deploy \
    --name "$name" \
    --runtime Nodejs16.13 \
    --envId "$envId" \
    --projectRoot "$(pwd)/$fn" \
    --remoteRoot "/"
  echo "<== $name 完成"
done

echo "全部云函数部署完成"