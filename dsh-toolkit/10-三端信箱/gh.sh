#!/bin/bash
# GitHub API 健壮客户端：绕过 HTTP/2 拦截 + 自动重试 + 多端点兜底
TOKEN="${GITHUB_TOKEN:?请设置 GITHUB_TOKEN 环境变量}"
GHIP=$(getent ahostsv4 github.com | awk '{print $1}' | head -1)
[ -z "$GHIP" ] && GHIP="43.139.79.195"

gh_call() {
  local method="$1" path="$2" data="$3"
  local attempt=0 max=6 url="https://api.github.com$path"
  while [ $attempt -lt $max ]; do
    attempt=$((attempt+1))
    local args=(--http1.1 -s --max-time 20 --resolve "api.github.com:443:$GHIP"
      -H "Authorization: Bearer $TOKEN" -H "Accept: application/vnd.github+json"
      -H "User-Agent: dsh-hub" -w "\n__HTTP__:%{http_code}")
    [ -n "$method" ] && args+=(-X "$method")
    [ -n "$data" ] && args+=(-H "Content-Type: application/json" -d "$data")
    local out
    out=$(curl "${args[@]}" "$url" 2>/dev/null)
    local code=$(echo "$out" | grep -o '__HTTP__:[0-9]*' | tail -1 | cut -d: -f2)
    local body=$(echo "$out" | sed '/__HTTP__:/d')
    if [ "$code" = "200" ] || [ "$code" = "201" ] || [ "$code" = "204" ]; then
      echo "$body"; return 0
    fi
    # 404/422 是业务错误，不重试
    if [ "$code" = "404" ] || [ "$code" = "422" ] || [ "$code" = "409" ]; then
      echo "$body"; return 1
    fi
    sleep $((attempt * 2))
  done
  echo "{\"error\":\"all retries failed\",\"last\":\"$body\"}"
  return 2
}

# CLI: gh.sh GET /path | gh.sh PUT /path '{"json"}'
gh_call "${1:-GET}" "$2" "${3:-}"
