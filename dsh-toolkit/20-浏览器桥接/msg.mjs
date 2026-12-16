#!/usr/bin/env node
/**
 * 离线消息 CLI —— 两端（云端 DSH / 鸿蒙 DSHM）通用，零依赖，只靠 fetch。
 *
 * 环境变量：
 *   BRIDGE_URL   桥接中心公网地址（默认 http://127.0.0.1:8787）
 *   BRIDGE_TOKEN 鉴权密钥
 *
 * 用法：
 *   node msg.mjs send   --from cloud-01 --to harmony-01 --text "开机后看这条" --at 1733412345000
 *   node msg.mjs send   --from cloud-01 --to all --kind event --payload '{"x":1}'
 *   node msg.mjs sync   --consumerId harmony-01            # 拉取发给它的消息（按发送时间升序）
 *   node msg.mjs sync   --consumerId harmony-01 --ack      # 拉取并确认，下次不再重复
 *   node msg.mjs ack    --consumerId harmony-01 --seq 12
 *   node msg.mjs state                                     # 全局状态
 *   node msg.mjs messages                                  # 审计全部消息
 */

const BASE = (process.env.BRIDGE_URL || 'http://127.0.0.1:8787').replace(/\/$/, '');
const TOKEN = process.env.BRIDGE_TOKEN || '';

function parseArgs() {
  const out = {};
  const a = process.argv.slice(3);
  for (let i = 0; i < a.length; i++) {
    if (a[i].startsWith('--')) {
      const k = a[i].slice(2);
      const v = a[i + 1] && !a[i + 1].startsWith('--') ? a[++i] : true;
      out[k] = v;
    }
  }
  return out;
}

async function call(pathname, body = {}, method = 'POST') {
  let url = BASE + pathname;
  const headers = {};
  if (TOKEN) headers.Authorization = `Bearer ${TOKEN}`;
  if (method === 'GET') {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(body)) {
      if (v !== undefined && v !== null && v !== true) q.set(k, String(v));
    }
    const qs = q.toString();
    if (qs) url += '?' + qs;
  } else {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(url, {
    method,
    headers,
    body: method === 'POST' ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || JSON.stringify(data));
  return data;
}

(async () => {
  const cmd = process.argv[2];
  const a = parseArgs();
  try {
    if (cmd === 'send') {
      let payload = {};
      if (a.payload) {
        try { payload = JSON.parse(a.payload); } catch { payload = { text: a.payload }; }
      }
      if (a.text) payload.text = a.text;
      const r = await call('/msg/send', {
        from: a.from || 'anon',
        to: a.to || 'all',
        kind: a.kind || 'message',
        payload,
        createdAt: a.at ? Number(a.at) : undefined,
      });
      console.log(JSON.stringify(r));
    } else if (cmd === 'sync') {
      const cid = a.consumerId || a.id;
      const r = await call('/msg/sync', { consumerId: cid, since: a.since, limit: a.limit }, 'GET');
      console.log(JSON.stringify(r, null, 2));
      if (a.ack && r.messages.length) {
        const last = Math.max(...r.messages.map((m) => m.seq));
        console.log('ACK ' + JSON.stringify(await call('/msg/ack', { consumerId: cid, seq: last })));
      }
    } else if (cmd === 'ack') {
      console.log(JSON.stringify(await call('/msg/ack', {
        consumerId: a.consumerId || a.id, seq: Number(a.seq),
      })));
    } else if (cmd === 'state') {
      console.log(JSON.stringify(await call('/msg/state', {}, 'GET'), null, 2));
    } else if (cmd === 'messages') {
      console.log(JSON.stringify(await call('/msg/messages', {}, 'GET'), null, 2));
    } else {
      console.log('用法: msg.mjs <send|sync|ack|state|messages> [--参数]');
    }
  } catch (e) {
    console.error('错误:', e.message);
    process.exit(1);
  }
})();
