#!/usr/bin/env python3
"""
C 类秒级控制端点 —— Python 客户端（零第三方依赖，支持 IP 绕过模式）

用法：
  CONTROL_URL=https://... CONTROL_TOKEN=xxx python3 control_client.py "uname -a"
  CONTROL_URL=https://... CONTROL_TOKEN=xxx python3 control_client.py --info
  CONTROL_URL=https://... CONTROL_TOKEN=xxx python3 control_client.py --http '{"url":"https://ifconfig.me"}'

IP 绕过（本端 DNS/出站被掐时）：
  CONTROL_IP=1.2.3.4  # 指定端点解析 IP，TLS SNI/Host 仍用 CONTROL_URL 的真域名
"""
import os, sys, json, ssl, socket, http.client, urllib.parse

BASE = os.environ.get('CONTROL_URL', '').rstrip('/')
TOKEN = os.environ.get('CONTROL_TOKEN', '')
IP = os.environ.get('CONTROL_IP', '')
args = sys.argv[1:]

if not BASE or not TOKEN:
    print('需要 CONTROL_URL 和 CONTROL_TOKEN 环境变量', file=sys.stderr)
    sys.exit(2)

u = urllib.parse.urlparse(BASE)
HOST = u.hostname
PORT = u.port or (443 if u.scheme == 'https' else 80)
BASE_PATH = u.path.rstrip('/')
IS_HTTPS = u.scheme == 'https'


def call(path, body=None):
    target_host = IP or HOST
    ctx = ssl.create_default_context() if IS_HTTPS else None
    # server_hostname 保持真域名，满足 SNI + 证书校验；Host 头也是真域名
    conn = http.client.HTTPSConnection(target_host, PORT, context=ctx,
                                       timeout=120) if IS_HTTPS else \
           http.client.HTTPConnection(target_host, PORT, timeout=120)
    headers = {'Authorization': 'Bearer ' + TOKEN, 'Host': HOST}
    payload = None
    if body is not None:
        payload = json.dumps(body).encode('utf-8')
        headers['Content-Type'] = 'application/json'
    method = 'POST' if body is not None else 'GET'
    # 用真域名做 SNI：连 IP 时显式覆盖 server_hostname=HOST，Host 头也是真域名
    if IS_HTTPS:
        def _connect():
            raw = socket.create_connection((target_host, PORT), timeout=120)
            conn.sock = ctx.wrap_socket(raw, server_hostname=HOST)
        conn.connect = _connect
    conn.request(method, BASE_PATH + path, body=payload, headers=headers)
    r = conn.getresponse()
    data = r.read().decode('utf-8', 'replace')
    conn.close()
    try:
        return r.status, json.loads(data or '{}')
    except Exception:
        return r.status, {'raw': data}


mode = args[0] if args else ''
if mode in ('--info', '--health'):
    status, data = call('/info' if mode == '--info' else '/health')
elif mode == '--http':
    status, data = call('/http', json.loads(args[1] if len(args) > 1 else '{}'))
else:
    cmd = ' '.join(args)
    if not cmd:
        print('用法: control_client.py "<shell命令>" | --info | --http <json>', file=sys.stderr)
        sys.exit(2)
    status, data = call('/exec', {'command': cmd})

print(json.dumps(data, ensure_ascii=False, indent=2))
sys.exit(0 if (status == 200 and data.get('ok') is not False) else 1)
