#!/usr/bin/env node
/**
 * GitHub 信箱中枢 —— 基于 GitHub 仓库的离线消息中心（零依赖）
 * ------------------------------------------------------------
 * 核心思想：GitHub 仓库文件 7×24 在线、免费、永不休眠，当"信箱"最合适。
 * 两端（本地 DSHM / 云端 DSH / 沙箱）都读写同一个 messages.json：
 *   - 消息落盘到仓库，任何端关机都不影响
 *   - 按 createdAt 排序同步，按 seq + 每端 ACK 位点保证不重不漏
 *
 * 相比之前跑在沙箱上的 server.mjs：
 *   ✅ 永不休眠（GitHub 托管）
 *   ✅ 免费（私有仓库 5000 API 请求/小时，够用）
 *   ✅ 无需公网隧道
 *   ✅ 两端无需同时在线
 *
 * 依赖 ghstore.mjs（GitHub 读写适配器）
 * 前置：GITHUB_TOKEN 需 Contents: read and write 权限
 */

import { read, write } from './ghstore.mjs';

const EMPTY = { seq: 0, messages: [], offsets: {} };

async function load() {
  const r = await read();
  if (r.ok && r.content && Array.isArray(r.content.messages)) return r.content;
  return { ...EMPTY };
}

async function save(state) {
  return await write(state);
}

function cmdSend(from, to, text, at) {
  return async () => {
    const s = await load();
    const msg = {
      seq: ++s.seq,
      from, to,
      payload: { text },
      createdAt: Number(at) || Date.now(),
      receivedAt: Date.now(),
    };
    s.messages.push(msg);
    const r = await save(s);
    return r.ok
      ? { ok: true, seq: msg.seq, id: msg.seq }
      : { ok: false, error: r.error };
  };
}

function cmdSync(consumerId) {
  return async () => {
    const s = await load();
    const offset = s.offsets[consumerId] || 0;
    const list = s.messages
      .filter((m) => m.seq > offset && (m.to === consumerId || m.to === 'all'))
      .sort((a, b) => a.createdAt - b.createdAt || a.seq - b.seq);
    return { ok: true, consumerId, since: offset, messages: list, latest: s.seq };
  };
}

function cmdAck(consumerId, seq) {
  return async () => {
    const s = await load();
    s.offsets[consumerId] = Math.max(s.offsets[consumerId] || 0, Number(seq) || 0);
    const r = await save(s);
    return r.ok ? { ok: true, offset: s.offsets[consumerId] } : { ok: false, error: r.error };
  };
}

function cmdState() {
  return async () => {
    const s = await load();
    const pending = {};
    for (const [cid, off] of Object.entries(s.offsets)) {
      pending[cid] = s.messages.filter((m) => m.seq > off && (m.to === cid || m.to === 'all')).length;
    }
    return { ok: true, total: s.messages.length, seq: s.seq, offsets: s.offsets, pending };
  };
}

const [cmd, ...args] = process.argv.slice(2);
let fn;
if (cmd === 'send') fn = cmdSend(args[0] || 'anon', args[1] || 'all', args[2] || '', args[3]);
else if (cmd === 'sync') fn = cmdSync(args[0] || 'anon');
else if (cmd === 'ack') fn = cmdAck(args[0] || 'anon', args[1] || 0);
else if (cmd === 'state') fn = cmdState();
else {
  console.log(`用法（先设 GITHUB_TOKEN / GH_REPO / GH_FILE）:
  node hub.mjs send <from> <to> <text> [createdAt毫秒]
  node hub.mjs sync <consumerId>
  node hub.mjs ack  <consumerId> <seq>
  node hub.mjs state`);
  process.exit(1);
}

fn().then((r) => console.log(JSON.stringify(r, null, 2)))
   .catch((e) => { console.error(JSON.stringify({ ok: false, error: String(e.message || e) })); process.exit(1); });
