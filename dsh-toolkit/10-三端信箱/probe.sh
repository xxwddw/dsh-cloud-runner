#!/bin/bash
# GitHub 中枢连通性与权限自检
# 用法: GITHUB_TOKEN=xxx ./probe.sh
TOKEN="${GITHUB_TOKEN:?请设置 GITHUB_TOKEN}"
GHIP=$(getent ahostsv4 github.com | awk '{print $1}' | head -1)
[ -z "$GHIP" ] && GHIP="43.139.79.195"

call() {
  local method="$1" path="$2" data="${3:-}"
  local args=(--http1.1 -s --max-time 25 --resolve "api.github.com:443:$GHIP"
    -H "Authorization: Bearer $TOKEN" -H "Accept: application/vnd.github+json"
    -H "User-Agent: dsh-hub" -w "\n__CODE__:%{http_code}")
  [ "$method" != "GET" ] && args+=(-X "$method")
  [ -n "$data" ] && args+=(-H "Content-Type: application/json" -d "$data")
  local out code=""
  for i in 1 2 3 4 5; do
    out=$(curl "${args[@]}" "https://api.github.com$path" 2>/dev/null)
    code=$(echo "$out" | grep -o '__CODE__:[0-9]*' | tail -1 | cut -d: -f2)
    [ -n "$code" ] && [ "$code" != "000" ] && break
    sleep 2
  done
  BODY=$(echo "$out" | sed '/__CODE__:/d')
  CODE="$code"
}

printf "%-28s" "GitHub IP: $GHIP"
call GET "/rate_limit"
echo "API 额度: $CODE ($(echo "$BODY" | grep -o '"remaining":[0-9]*' | head -1))"

call GET "/user/repos?per_page=1"
echo "列仓库:   $CODE"

REPO=$(echo "$BODY" | python3 -c 'import sys,json; d=json.load(sys.stdin); print(d[0]["full_name"] if isinstance(d,list) and d else "")' 2>/dev/null)
[ -n "$REPO" ] && call GET "/repos/$REPO/contents/" && echo "读文件:   $CODE ($REPO)"

# 写权限探测（用唯一文件名，避免污染）
PROBE=".dsh-hub-probe-$(date +%s)"
call PUT "/repos/$REPO/contents/$PROBE" "{\"message\":\"probe\",\"content\":\"b2s=\"}"
if [ "$CODE" = "201" ] || [ "$CODE" = "200" ]; then
  echo "写权限:   ✅ 可写（Contents: write 已开）"
  # 清理探测文件
  SHA=$(echo "$BODY" | python3 -c 'import sys,json; print(json.load(sys.stdin)["content"]["sha"])' 2>/dev/null)
  [ -n "$SHA" ] && call DELETE "/repos/$REPO/contents/$PROBE" "{\"message\":\"cleanup\",\"sha\":\"$SHA\"}"
else
  echo "写权限:   ❌ $CODE → $(echo "$BODY" | python3 -c 'import sys,json; print(json.load(sys.stdin).get("message",""))' 2>/dev/null)"
  echo "          需在 GitHub token 设置里勾选 Contents: read and write"
fi
