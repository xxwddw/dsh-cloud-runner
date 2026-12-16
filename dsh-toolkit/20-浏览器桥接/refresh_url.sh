#!/bin/sh
# 隧道地址自动发现：把当前公网地址写进 bridge_url.txt
# 两端的 worker/客户端读这个文件即可，隧道重连换地址后自动跟上。
# 用法：后台跑这个脚本（每 30 秒刷新一次）
LOG=${1:-/tmp/lhr.log}
OUT="$(cd "$(dirname "$0")" && pwd)/bridge_url.txt"
while true; do
  URL=$(grep -oE 'https://[a-z0-9]+\.app\.lhr\.life' "$LOG" 2>/dev/null | tail -1)
  if [ -n "$URL" ]; then
    # 做一次健康检查再写入，避免写入断链地址
    CODE=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$URL/health" \
           -H "Authorization: ${BRIDGE_TOKEN_HEADER:-Bearer demo123}" 2>/dev/null)
    if [ "$CODE" = "200" ]; then
      echo "$URL" > "$OUT.tmp" && mv "$OUT.tmp" "$OUT"
    fi
  fi
  sleep 30
done
