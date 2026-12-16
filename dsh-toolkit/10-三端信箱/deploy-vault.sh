#!/bin/bash
# 一键部署：金库写入私有仓库 + 代码推送到公开仓库（全程重试）
set -u
cd /workspace/dsh-hub
source ./ghcurl.sh

echo "=== [1/2] 写金库到私有仓库 xxwddw/ttt ==="
CONTENT=$(base64 -w0 /tmp/vault-init.json)
# 先看是否已存在（拿 sha）
EXIST=$(ghcurl GET "https://api.github.com/repos/xxwddw/ttt/contents/hub/secrets.json" "" 2>/dev/null)
SHA=$(echo "$EXIST" | python3 -c 'import sys,json; print(json.load(sys.stdin).get("sha",""))' 2>/dev/null || echo "")
if [ -n "$SHA" ]; then
  PAYLOAD=$(python3 -c 'import json,sys; print(json.dumps({"message":"update vault","content":sys.argv[1],"sha":sys.argv[2]}))' "$CONTENT" "$SHA")
else
  PAYLOAD=$(python3 -c 'import json,sys; print(json.dumps({"message":"init vault","content":sys.argv[1]}))' "$CONTENT")
fi
R=$(ghcurl PUT "https://api.github.com/repos/xxwddw/ttt/contents/hub/secrets.json" "$PAYLOAD" 2>/dev/null)
echo "$R" | python3 -c 'import sys,json; d=json.load(sys.stdin); print("金库写入:", "OK" if "content" in d else d.get("message",d))' 2>/dev/null || echo "金库写入返回结果见上"

echo "=== [2/2] 推代码到公开仓库 xxwddw/dsh-cloud-runner ==="
# 映射：本地文件 -> 仓库路径
push_file() {
  local local="$1" remote="$2"
  local b64=$(base64 -w0 "$local")
  # 拿现有 sha（若存在）
  local ex=$(ghcurl GET "https://api.github.com/repos/xxwddw/dsh-cloud-runner/contents/$remote" "" 2>/dev/null)
  local sha=$(echo "$ex" | python3 -c 'import sys,json; print(json.load(sys.stdin).get("sha",""))' 2>/dev/null || echo "")
  local payload
  if [ -n "$sha" ]; then
    payload=$(python3 -c 'import json,sys; print(json.dumps({"message":"update '"$remote"'","content":sys.argv[1],"sha":sys.argv[2]}))' "$b64" "$sha")
  else
    payload=$(python3 -c 'import json,sys; print(json.dumps({"message":"add '"$remote"'","content":sys.argv[1]}))' "$b64")
  fi
  local r=$(ghcurl PUT "https://api.github.com/repos/xxwddw/dsh-cloud-runner/contents/$remote" "$payload" 2>/dev/null)
  echo "$remote" | tr -d '\n'
  echo "$r" | python3 -c 'import sys,json; d=json.load(sys.stdin); print(" =>", "OK" if "content" in d else d.get("message",d))' 2>/dev/null || echo " => (见上)"
}
mkdir -p /tmp/dsh-push2/tools /tmp/dsh-push2/.github/workflows
cp ghstore.mjs secrets.mjs gh-actions-worker.mjs /tmp/dsh-push2/tools/
cp .github/workflows/dsh-cloud-worker.yml /tmp/dsh-push2/.github/workflows/
push_file /tmp/dsh-push2/tools/ghstore.mjs          tools/ghstore.mjs
push_file /tmp/dsh-push2/tools/secrets.mjs          tools/secrets.mjs
push_file /tmp/dsh-push2/tools/gh-actions-worker.mjs tools/gh-actions-worker.mjs
push_file /tmp/dsh-push2/.github/workflows/dsh-cloud-worker.yml .github/workflows/dsh-cloud-worker.yml
echo "=== 部署脚本结束 ==="
