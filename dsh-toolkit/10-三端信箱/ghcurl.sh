#!/bin/bash
# 健壮 GitHub API 客户端：CA + HTTP/1.1 + 快速重试
TOKEN="${GITHUB_TOKEN:?需要 GITHUB_TOKEN}"
CA="${GH_CA_BUNDLE:-/etc/zeroproxy-tls/ca-bundle.pem}"
CA_ARG=""
[ -f "$CA" ] && CA_ARG="--cacert $CA"

ghcurl() {
  local method="$1" url="$2" data="$3"
  local attempt=0 max=40
  local args=(--http1.1 -s --max-time 8 $CA_ARG -w '\n__CODE__:%{http_code}'
    -H "Authorization: Bearer $TOKEN" -H "Accept: application/vnd.github+json"
    -H "User-Agent: dsh-hub" -X "$method")
  [ -n "$data" ] && args+=(-H "Content-Type: application/json" -d "$data")
  while [ $attempt -lt $max ]; do
    attempt=$((attempt+1))
    local out
    out=$(curl "${args[@]}" "$url" 2>/dev/null)
    local code=$(echo "$out" | grep -o '__CODE__:[0-9]*' | tail -1 | cut -d: -f2)
    local body=$(echo "$out" | sed 's/__CODE__:[0-9]*//')
    case "$code" in
      200|201|204) echo "$body"; return 0 ;;
      404|409|422) echo "$body"; return 1 ;;
    esac
    printf 'r' >&2   # 每次重试打一个点，日志可见进度
    sleep 1
  done
  echo '{"error":"retries exhausted"}'; return 2
}
