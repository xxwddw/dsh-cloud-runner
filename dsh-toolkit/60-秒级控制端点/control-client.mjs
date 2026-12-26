#!/usr/bin/env node
/**
 * C 类秒级控制端点 —— Node 客户端（零依赖）
 * 用法：
 *   CONTROL_URL=https://... CONTROL_TOKEN=xxx node control-client.mjs "uname -a"
 *   CONTROL_URL=https://... CONTROL_TOKEN=xxx node control-client.mjs --info
 *   CONTROL_URL=https://... CONTROL_TOKEN=xxx node control-client.mjs --http '{"url":"https://ifconfig.me"}'
 */
const BASE = (process.env.CONTROL_URL || '').replace(/\/$/, '');
const TOKEN = process.env.CONTROL_TOKEN || '';
const args = process.argv.slice(2);

if (!BASE || !TOKEN) {
  console.error('需要 CONTROL_URL 和 CONTROL_TOKEN 环境变量');
  process.exit(2);
}

async function call(path, body) {
  const r = await fetch(BASE + path, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${TOKEN}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(Number(process.env.CLIENT_TIMEOUT_MS || 120000)),
  });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}

const mode = args[0] || '';
(async () => {
  let r;
  if (mode === '--info' || mode === '--health') {
    r = await call(mode === '--info' ? '/info' : '/health');
  } else if (mode === '--http') {
    r = await call('/http', JSON.parse(args[1] || '{}'));
  } else {
    const command = args.join(' ');
    if (!command) { console.error('用法: control-client.mjs "<shell命令>" | --info | --http <json>'); process.exit(2); }
    r = await call('/exec', { command });
  }
  console.log(JSON.stringify(r.data, null, 2));
  if (r.status !== 200 || r.data.ok === false) process.exit(1);
})().catch((e) => { console.error('请求失败:', e.message); process.exit(1); });
