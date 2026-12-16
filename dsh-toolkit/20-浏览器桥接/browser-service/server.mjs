/**
 * browser-bridge / 远程浏览器服务
 * ------------------------------------------------------------
 * 把一个"已经登录、能过人机验证"的 Chrome，包装成一组 HTTP 接口。
 * 任何能发 HTTP 请求的设备（鸿蒙 DSHM、云端 DSH、手机、脚本）都能借用
 * 这个浏览器，而自己完全不需要浏览器渲染能力。
 *
 * 零依赖：只用 Node 22+ 自带的 fetch / WebSocket / http。
 * 启动：  CDP_HTTP=http://127.0.0.1:9223 BRIDGE_TOKEN=你的密钥 node server.mjs
 * 端口：  默认 8787，可用 PORT 改。
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const CDP_HTTP = process.env.CDP_HTTP || 'http://127.0.0.1:9223';
const PORT = Number(process.env.PORT || 8787);
const TOKEN = process.env.BRIDGE_TOKEN || '';
const CDP_TIMEOUT = Number(process.env.CDP_TIMEOUT || 30000);
const DATA_DIR = process.env.MSG_DATA_DIR || path.join(process.cwd(), 'data');
const DATA_FILE = path.join(DATA_DIR, 'messages.json');

// ---------- CDP 连接管理（每个标签页一个 WebSocket） ----------
const connections = new Map(); // targetId -> { ws, seq, pending }

async function listTargets() {
  const res = await fetch(`${CDP_HTTP}/json/list`);
  if (!res.ok) throw new Error(`CDP list failed: ${res.status}`);
  return await res.json();
}

async function newTab(url = 'about:blank') {
  // Chrome 的 /json/new 需要 PUT
  const res = await fetch(`${CDP_HTTP}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
  if (!res.ok) throw new Error(`CDP new tab failed: ${res.status}`);
  return await res.json();
}

async function connect(target) {
  const id = target.id;
  if (connections.has(id)) return connections.get(id);

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  const c = { ws, seq: 0, pending: new Map() };

  ws.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.id && c.pending.has(msg.id)) {
      const { resolve, reject } = c.pending.get(msg.id);
      c.pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  });

  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('WebSocket connect error')), { once: true });
  });

  connections.set(id, c);
  return c;
}

function send(c, method, params = {}) {
  const id = ++c.seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      c.pending.delete(id);
      reject(new Error(`CDP timeout: ${method}`));
    }, CDP_TIMEOUT);
    c.pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    c.ws.send(JSON.stringify({ id, method, params }));
  });
}

// ---------- 找一个可用标签页 ----------
async function pickTarget(targetId) {
  const targets = await listTargets();
  const pages = targets.filter((t) => t.type === 'page');
  if (!pages.length) throw new Error('没有可用的浏览器标签页');
  if (targetId) {
    const t = pages.find((x) => x.id === targetId || x.url?.includes(targetId));
    if (!t) throw new Error(`找不到标签页: ${targetId}`);
    return t;
  }
  // 优先返回当前活动的普通页面（排除 devtools 等）
  return pages[0];
}

// ---------- 业务能力 ----------
async function navigate(url, targetId, waitMs = 1500) {
  const t = targetId ? await pickTarget(targetId) : await newTab(url);
  const c = await connect(t);
  await send(c, 'Page.enable');
  await send(c, 'Page.navigate', { url });
  if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
  const r = await send(c, 'Runtime.evaluate', {
    expression: '({url:location.href,title:document.title})',
    returnByValue: true,
  });
  return { targetId: t.id, ...(r.result?.value || {}) };
}

async function evaluate(expression, targetId) {
  const t = await pickTarget(targetId);
  const c = await connect(t);
  const r = await send(c, 'Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
    userGesture: true,
  });
  if (r.exceptionDetails) {
    throw new Error(r.exceptionDetails.exception?.description || 'JS 执行异常');
  }
  return r.result?.value;
}

async function content(targetId) {
  return await evaluate(
    '({url:location.href,title:document.title,text:document.body?document.body.innerText.slice(0,20000):""})',
    targetId,
  );
}

async function cookies(targetId) {
  const t = await pickTarget(targetId);
  const c = await connect(t);
  const r = await send(c, 'Network.getCookies');
  return (r.cookies || []).map((x) => ({ name: x.name, domain: x.domain, path: x.path }));
}

// ---------- 共享任务队列（内存中，进程重启会清空；后续可换持久化） ----------
// 设计：两端 worker 都连同一个桥接服务，谁在线谁领任务，实现互为热备。
const QUEUE = [];          // 待办任务
const WORKERS = new Map(); // workerId -> lastSeen 时间戳
const RESULTS = new Map(); // taskId -> 结果

function touchWorker(id) {
  if (id) WORKERS.set(id, Date.now());
}
function liveWorkers() {
  const now = Date.now();
  const live = {};
  for (const [id, t] of WORKERS) if (now - t < 60000) live[id] = t;
  return live;
}

// ---------- 离线消息中心（持久化，按发送时间同步） ----------
// 场景：A 端关机期间，B 端发的消息全部落盘保存；A 端开机上线后，
//       按"发送时间"顺序一次性补齐所有错过的消息。
// 设计要点：
//   * seq：服务端全局递增序号，保证可靠补发（不会因时间戳相同而漏消息）
//   * createdAt：发送方时间戳，作为同步时的排序主键（用户要的"按发送时间"）
//   * receivedAt：服务端接收时间，审计兜底
//   * offsets[consumerId]：各端 ACK 到的位点，保证至少一次投递且不重复消费
//   * 落盘用 临时文件 + rename 原子替换，服务重启不丢
let STATE = { seq: 0, messages: [], offsets: {}, presence: {} };
try {
  if (fs.existsSync(DATA_FILE)) {
    STATE = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    STATE.messages = STATE.messages || [];
    STATE.offsets = STATE.offsets || {};
    STATE.presence = STATE.presence || {};
    STATE.seq = STATE.seq || STATE.messages.reduce((m, x) => Math.max(m, x.seq || 0), 0);
  }
  console.log(`[msg-center] 已加载 ${STATE.messages.length} 条消息，seq=${STATE.seq}，数据文件=${DATA_FILE}`);
} catch (e) {
  console.error('[msg-center] 读取持久化数据失败，使用空状态:', e.message);
}

function saveState() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(STATE));
    fs.renameSync(tmp, DATA_FILE);
  } catch (e) {
    console.error('[msg-center] 持久化失败:', e.message);
  }
}

function sendMessage({ from, to, kind, payload, createdAt }) {
  const now = Date.now();
  const msg = {
    seq: ++STATE.seq,
    id: randomUUID(),
    from: from || 'anon',
    to: to || 'all',
    kind: kind || 'message',
    payload: payload ?? {},
    createdAt: Number(createdAt) || now, // 发送方时间：排序主键
    receivedAt: now,                      // 服务器接收时间：审计兜底
    ackedBy: {},
  };
  STATE.messages.push(msg);
  saveState();
  return msg;
}

function syncMessages({ consumerId, since, limit }) {
  const cid = consumerId || 'anon';
  // 注意：未传 since 时值是 null，Number(null)=0 会被误当显式位点，必须排除
  const hasSince = since !== undefined && since !== null && since !== '' && Number.isFinite(Number(since));
  const offset = hasSince ? Number(since) : (STATE.offsets[cid] || 0);
  let list = STATE.messages.filter((m) => m.seq > offset && (m.to === 'all' || m.to === cid));
  // 按发送时间升序；时间相同用 seq 保证顺序稳定
  list.sort((a, b) => (a.createdAt - b.createdAt) || (a.seq - b.seq));
  const total = list.length;
  if (limit && limit > 0) list = list.slice(0, limit);
  return {
    consumerId: cid,
    since: offset,
    messages: list,
    latest: STATE.seq,
    remaining: total - list.length,
    serverTime: Date.now(),
  };
}

function ackMessages({ consumerId, seq }) {
  const cid = consumerId || 'anon';
  const s = Number(seq) || 0;
  STATE.offsets[cid] = Math.max(STATE.offsets[cid] || 0, s);
  for (const m of STATE.messages) if (m.seq <= s) m.ackedBy[cid] = Date.now();
  saveState();
  return { ok: true, consumerId: cid, offset: STATE.offsets[cid] };
}

// ---------- HTTP 服务 ----------
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

async function readBody(req) {
  let data = '';
  for await (const chunk of req) data += chunk;
  if (!data) return {};
  try { return JSON.parse(data); } catch { return {}; }
}

const server = http.createServer(async (req, res) => {
  try {
    // 鉴权：鸿蒙/云端调用都要带 token，防止浏览器被滥用
    if (TOKEN && req.headers.authorization !== `Bearer ${TOKEN}`) {
      return json(res, 401, { error: 'unauthorized' });
    }
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const path = url.pathname;
    const body = req.method === 'POST' ? await readBody(req) : {};
    const targetId = body.targetId || url.searchParams.get('targetId') || undefined;

    if (path === '/health') {
      const targets = await listTargets();
      return json(res, 200, { ok: true, tabs: targets.filter((t) => t.type === 'page').length });
    }
    if (path === '/tabs') {
      const targets = await listTargets();
      return json(res, 200, {
        tabs: targets.filter((t) => t.type === 'page').map((t) => ({ id: t.id, url: t.url, title: t.title })),
      });
    }
    if (path === '/navigate' && req.method === 'POST') {
      if (!body.url) return json(res, 400, { error: 'url required' });
      return json(res, 200, await navigate(body.url, body.targetId, body.waitMs));
    }
    if (path === '/js' && req.method === 'POST') {
      if (!body.expression) return json(res, 400, { error: 'expression required' });
      return json(res, 200, { result: await evaluate(body.expression, body.targetId) });
    }
    if (path === '/content' && req.method === 'POST') {
      return json(res, 200, await content(targetId));
    }
    if (path === '/cookies') {
      return json(res, 200, { cookies: await cookies(targetId || url.searchParams.get('targetId')) });
    }

    // ===== 共享任务队列 / 热备接口 =====
    // worker 心跳：报个到，证明自己在线
    if (path === '/worker/ping') {
      touchWorker(body.workerId || url.searchParams.get('workerId'));
      return json(res, 200, { ok: true, workers: Object.keys(liveWorkers()) });
    }
    // 投任务
    if (path === '/task/push') {
      if (!body.task) return json(res, 400, { error: 'task required' });
      const task = {
        id: body.id || randomUUID(),
        kind: body.task.kind || 'js',
        payload: body.task.payload ?? {},
        createdAt: Date.now(),
        status: 'pending',
      };
      QUEUE.push(task);
      return json(res, 200, { ok: true, id: task.id });
    }
    // 领任务：原子取出一个 pending，标记 running，返回给 worker
    if (path === '/task/claim') {
      touchWorker(body.workerId);
      const t = QUEUE.find((x) => x.status === 'pending');
      if (!t) return json(res, 200, { task: null, queue: QUEUE.length });
      t.status = 'running';
      t.claimedBy = body.workerId || 'anon';
      t.claimedAt = Date.now();
      return json(res, 200, { task: t, queue: QUEUE.filter((x) => x.status === 'pending').length });
    }
    // 交结果
    if (path === '/task/done') {
      const t = QUEUE.find((x) => x.id === body.id);
      if (t) { t.status = 'done'; t.result = body.result; t.doneAt = Date.now(); }
      RESULTS.set(body.id, { status: body.status || 'ok', result: body.result, by: body.workerId });
      return json(res, 200, { ok: true });
    }
    // 任务失败：退回队列让别的 worker 接手（热备核心）
    if (path === '/task/fail') {
      const t = QUEUE.find((x) => x.id === body.id);
      if (t) { t.status = 'pending'; delete t.claimedBy; }
      return json(res, 200, { ok: true });
    }
    // 查任务结果
    if (path === '/task/result') {
      const id = body.id || url.searchParams.get('id');
      const t = QUEUE.find((x) => x.id === id);
      return json(res, 200, { task: t || null, result: RESULTS.get(id) || null });
    }
    // 队列概览
    if (path === '/queue') {
      return json(res, 200, {
        pending: QUEUE.filter((x) => x.status === 'pending').length,
        running: QUEUE.filter((x) => x.status === 'running').length,
        done: QUEUE.filter((x) => x.status === 'done').length,
        workers: Object.keys(liveWorkers()),
      });
    }

    // ===== 离线消息中心 / 按发送时间同步 =====
    // 投消息：即使接收端关机也照常落盘
    if (path === '/msg/send' && req.method === 'POST') {
      const m = sendMessage(body);
      return json(res, 200, { ok: true, seq: m.seq, id: m.id, createdAt: m.createdAt });
    }
    // 同步：consumerId 报身份，服务端返回 seq > since 且发给它的消息，按发送时间升序
    if (path === '/msg/sync') {
      const cid = body.consumerId || url.searchParams.get('consumerId');
      const since = body.since ?? url.searchParams.get('since');
      const limit = Number(body.limit || url.searchParams.get('limit') || 0);
      STATE.presence[cid || 'anon'] = Date.now();
      saveState();
      return json(res, 200, syncMessages({ consumerId: cid, since, limit }));
    }
    // 确认消费位点：推进 offsets，下次同步不再重复
    if (path === '/msg/ack' && req.method === 'POST') {
      return json(res, 200, ackMessages(body));
    }
    // 全局状态概览
    if (path === '/msg/state') {
      const offsets = { ...STATE.offsets };
      const pending = {};
      for (const [cid, off] of Object.entries(offsets)) {
        pending[cid] = STATE.messages.filter((m) => m.seq > off && (m.to === 'all' || m.to === cid)).length;
      }
      return json(res, 200, {
        total: STATE.messages.length,
        seq: STATE.seq,
        offsets,
        pending,
        presence: STATE.presence,
      });
    }
    // 审计：查看全部原始消息（按 seq）
    if (path === '/msg/messages') {
      return json(res, 200, { messages: STATE.messages.map((m) => ({
        seq: m.seq, id: m.id, from: m.from, to: m.to, kind: m.kind,
        createdAt: m.createdAt, receivedAt: m.receivedAt, ackedBy: m.ackedBy,
      })) });
    }

    return json(res, 404, { error: 'not found' });
  } catch (e) {
    return json(res, 500, { error: String(e?.message || e) });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[browser-bridge] listening on http://0.0.0.0:${PORT}`);
  console.log(`[browser-bridge] CDP = ${CDP_HTTP}`);
  console.log(`[browser-bridge] auth = ${TOKEN ? 'ON' : 'OFF (no token set)'}`);
});
