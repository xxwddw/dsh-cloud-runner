#!/usr/bin/env node
/**
 * 端到端验证：关机端上线后按发送时间补发全部离线消息
 * 覆盖：乱序到达按时间排序 / ACK 不重复 / 目标端隔离 / 服务重启持久化 / 增量补发
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.join(__dirname, 'browser-service');
const DATA_DIR = path.join(__dirname, '.test-data');
const PORT = 8899;
const BASE = `http://127.0.0.1:${PORT}`;

fs.rmSync(DATA_DIR, { recursive: true, force: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[test]', ...a);

async function waitReady(timeoutMs = 10000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const res = await fetch(`${BASE}/msg/state`);
      if (res.ok) return;
    } catch {}
    await sleep(100);
  }
  throw new Error('服务启动超时');
}

function startServer() {
  const p = spawn(process.execPath, ['server.mjs'], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      PORT: String(PORT),
      MSG_DATA_DIR: DATA_DIR,
      BRIDGE_TOKEN: '',
      CDP_HTTP: 'http://127.0.0.1:1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  p.stdout.on('data', (d) => process.stdout.write('[server] ' + d));
  p.stderr.on('data', (d) => process.stderr.write('[server:err] ' + d));
  return p;
}

async function stopServer(p) {
  if (!p || p.killed) return;
  p.kill('SIGTERM');
  await new Promise((r) => { p.once('exit', r); setTimeout(r, 2000); });
}

async function api(pathname, body = {}, method = 'POST') {
  let url = BASE + pathname;
  const init = { method, headers: {} };
  if (method === 'GET') {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(body)) if (v !== undefined && v !== null) q.set(k, String(v));
    if (q.toString()) url += '?' + q;
  } else {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, init);
  return await res.json();
}

let server = null;
try {
  server = startServer();
  await waitReady();
  log('服务已启动');

  const t1 = 1700000000000, t2 = 1700000060000, t3 = 1700000120000, t4 = 1700000180000;

  // 模拟 harmony-01 关机期间，cloud-01 投了 4 条（故意乱序到达）
  await api('/msg/send', { from: 'cloud-01', to: 'harmony-01', kind: 'message', payload: { text: '第一条' }, createdAt: t3 });
  await api('/msg/send', { from: 'cloud-01', to: 'harmony-01', kind: 'message', payload: { text: '第二条' }, createdAt: t1 });
  await api('/msg/send', { from: 'cloud-01', to: 'harmony-01', kind: 'message', payload: { text: '第三条' }, createdAt: t2 });
  await api('/msg/send', { from: 'cloud-01', to: 'all', kind: 'event', payload: { text: '广播' }, createdAt: t2 + 1000 });
  log('已投递 4 条（3 条定点 + 1 条广播），到达顺序被打乱');

  // harmony-01 开机：按发送时间补齐
  let r = await api('/msg/sync', { consumerId: 'harmony-01' }, 'GET');
  assert.equal(r.messages.length, 4, '应收到 4 条');
  const times = r.messages.map((m) => m.createdAt);
  assert.deepEqual(times, [...times].sort((a, b) => a - b), '必须按发送时间升序');
  assert.equal(r.messages[0].payload.text, '第二条', '最早发送的应排第一');
  assert.equal(r.messages[2].kind, 'event', '广播应排在 t2 之后、t3 之前');
  assert.equal(r.messages[3].payload.text, '第一条', '最晚发送的应排最后');
  log('harmony-01 开机收到 4 条，顺序: ' + r.messages.map((m) => `${m.createdAt}/${m.payload.text}`).join(' → '));

  // ACK 后不再重复
  const lastSeq = Math.max(...r.messages.map((m) => m.seq));
  await api('/msg/ack', { consumerId: 'harmony-01', seq: lastSeq });
  r = await api('/msg/sync', { consumerId: 'harmony-01' }, 'GET');
  assert.equal(r.messages.length, 0, 'ACK 后不应重复');
  log('ACK 后再次同步: 0 条（无重复）');

  // 目标端隔离
  r = await api('/msg/sync', { consumerId: 'harmony-02' }, 'GET');
  assert.equal(r.messages.length, 1, 'harmony-02 只应收到广播 1 条');
  log('harmony-02 只收到广播 1 条（目标端隔离正确）');

  // 重启服务：验证位点与消息持久化
  log('重启服务验证持久化...');
  await stopServer(server);
  server = startServer();
  await waitReady();
  r = await api('/msg/sync', { consumerId: 'harmony-01' }, 'GET');
  assert.equal(r.messages.length, 0, '重启后位点应保持');

  await api('/msg/send', { from: 'cloud-01', to: 'harmony-01', kind: 'message', payload: { text: '重启后新增' }, createdAt: t4 });
  r = await api('/msg/sync', { consumerId: 'harmony-01' }, 'GET');
  assert.equal(r.messages.length, 1, '重启后新消息应可同步');
  assert.equal(r.messages[0].payload.text, '重启后新增');
  log('重启后: 旧消息不丢、位点不丢、新消息正常补发');

  log('最终状态: ' + JSON.stringify(await api('/msg/state', {}, 'GET')));
  log('✅ 全部断言通过');
} catch (e) {
  console.error('❌ 测试失败:', e);
  process.exitCode = 1;
} finally {
  await stopServer(server);
}
