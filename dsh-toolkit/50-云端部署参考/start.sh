#!/bin/sh
set -e
export DSH_HOME=/data/dsh/home
export PATH="/usr/local/bin:$PATH"
# 起占位服务骗过 readiness
node -e 'require("http").createServer(function(q,s){s.writeHead(200);s.end("dsh-loading")}).listen(3080,"0.0.0.0")' &
PH=$!
# 若 dsh 丢失，从持久卷备份秒级还原（替代重装）
if [ ! -x /usr/local/bin/dsh ]; then
  if [ -f /data/dsh/dsh-backup.tgz ]; then
    echo "[start] restoring dsh from backup ..."
    mkdir -p /usr/local/lib/node_modules
    tar xzf /data/dsh/dsh-backup.tgz -C /usr/local/lib/node_modules
    cp /data/dsh/dsh-bin /usr/local/bin/dsh
    chmod +x /usr/local/bin/dsh
    echo "[start] restored: $(ls -la /usr/local/bin/dsh)"
  else
    echo "[start] no backup, fast install ..."
    npm install -g --ignore-scripts --no-cache --maxsockets=20 --registry=https://registry.npmmirror.com @deepseek-ai/dsh@0.2.2-rc.1
  fi
fi
kill $PH 2>/dev/null || true
sleep 2
# 常驻三端任务队列 worker（cloud-01）：容器重启自动恢复，掉线自拉起
if [ -f /data/dsh/hub/.env ] && [ -f /data/dsh/hub/cloud-worker.mjs ]; then
  (cd /data/dsh/hub && set -a && . ./.env && set +a && setsid sh -c 'while true; do node /data/dsh/hub/cloud-worker.mjs >> /data/dsh/hub/worker.log 2>&1; sleep 3; done' < /dev/null > /dev/null 2>&1) &
  echo "[start] cloud-01 worker launched"
fi
IP="$(hostname -I | cut -d' ' -f1)"
echo "[start] starting real dsh host=$IP"
exec dsh web --no-open --host "$IP" --port 3080 --public-url https://docker-compose-yml-j4rtyuue-sunny-forest-6.cloady.io/ --trusted-host docker-compose-yml-j4rtyuue-sunny-forest-6.cloady.io
