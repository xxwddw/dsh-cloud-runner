#!/usr/bin/env node
/**
 * browser-bridge 通用客户端（零依赖，Node 18+ 即可）
 * ------------------------------------------------------------
 * 给"没有浏览器、但能发 HTTP"的设备用：鸿蒙 DSHM、云端 DSH、手机终端都可以。
 *
 * 用法（先设好 BRIDGE_URL 和 BRIDGE_TOKEN 环境变量）：
 *   node client.mjs health
 *   node client.mjs open    https://example.com
 *   node client.mjs js      'document.title'
 *   node client.mjs content
 *   node client.mjs click   'button.submit'
 *   node client.mjs type    'input[name=email]' 'a@b.com'
 *   node client.mjs tabs
 *   node client.mjs cookies
 *
 * 环境变量：
 *   BRIDGE_URL    远程浏览器服务地址，如 http://<你的云端域名>:8787
 *   BRIDGE_TOKEN  鉴权密钥（和服务端 BRIDGE_TOKEN 一致）
 *   BRIDGE_TARGET 可选，指定标签页 id
 */

const BASE = (process.env.BRIDGE_URL || 'http://127.0.0.1:8787').replace(/\/$/, '');
const TOKEN = process.env.BRIDGE_TOKEN || '';
const TARGET = process.env.BRIDGE_TARGET || undefined;

async function call(path, body = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
    },
    body: JSON.stringify({ ...body, ...(TARGET ? { targetId: TARGET } : {}) }),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  if (!res.ok) throw new Error(typeof data === 'object' ? (data.error || text) : text);
  return data;
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (!cmd) {
    console.log('用法: node client.mjs <health|open|js|content|click|type|tabs|cookies> [参数...]');
    process.exit(1);
  }
  let out;
  switch (cmd) {
    case 'health':   out = await call('/health'); break;
    case 'open':     out = await call('/navigate', { url: args[0], waitMs: Number(args[1] || 1500) }); break;
    case 'js':       out = await call('/js', { expression: args[0] }); break;
    case 'content':  out = await call('/content'); break;
    case 'click':    out = await call('/js', { expression: `(()=>{const e=document.querySelector(${JSON.stringify(args[0])});if(!e)return 'NOT_FOUND';e.click();return 'CLICKED';})()` }); break;
    case 'type':     out = await call('/js', { expression: `(()=>{const e=document.querySelector(${JSON.stringify(args[0])});if(!e)return 'NOT_FOUND';const s=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;s.call(e,${JSON.stringify(args[1]||'')});e.dispatchEvent(new Event('input',{bubbles:true}));return 'TYPED';})()` }); break;
    case 'tabs':     out = await call('/tabs'); break;
    case 'cookies':  out = await call('/cookies'); break;
    default: throw new Error(`未知命令: ${cmd}`);
  }
  console.log(typeof out === 'string' ? out : JSON.stringify(out, null, 2));
}

main().catch((e) => { console.error('错误:', e.message); process.exit(1); });
