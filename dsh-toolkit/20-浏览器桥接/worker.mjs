#!/usr/bin/env node
/**
 * 双端通用 worker（零依赖，Node 18+）
 * ------------------------------------------------------------
 * 云端 DSH 和鸿蒙 DSHM 跑的是同一份脚本，只是环境变量不同：
 *   WORKER_ID   身份，如 cloud-01 / harmony-01
 *   BRIDGE_URL  桥接中心公网地址（两端一样）
 *   BRIDGE_TOKEN 鉴权密钥（两端一样）
 *
 * 逻辑：心跳报到 → 领任务 → 执行 → 交结果。领不到就等一会儿再领。
 * 一个 worker 挂了，另一个自动接着领——这就是热备。
 *
 * 任务 kind 与执行方式：
 *   js       { expression }        在浏览器执行 JS
 *   open     { url }               打开网页
 *   content  {}                    取页面文字
 *   shell    { command }           在本机执行 shell（仅云端/DSHM 自己，不外包）
 *   echo     { text }              测试用
 */

const BASE = (process.env.BRIDGE_URL || 'http://127.0.0.1:8787').replace(/\/$/, '');
const TOKEN = process.env.BRIDGE_TOKEN || '';
const WORKER_ID = process.env.WORKER_ID || `worker-${process.pid}`;
const POLL_MS = Number(process.env.POLL_MS || 3000);

async function call(path, body = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
    },
    body: JSON.stringify({ ...body, workerId: WORKER_ID }),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!res.ok) throw new Error(data.error || text);
  return data;
}

async function bridge(path, body) {
  return await call(path, body);
}

async function execute(task) {
  const p = task.payload || {};
  switch (task.kind) {
    case 'js':      return await bridge('/js', { expression: p.expression });
    case 'open':    return await bridge('/navigate', { url: p.url, waitMs: p.waitMs });
    case 'content': return await bridge('/content', {});
    case 'echo':    return { echoed: p.text, by: WORKER_ID };
    case 'shell': {
      // 本机执行：让 DSH/DSHM 用自带命令行干活（不经过浏览器）
      const { execSync } = await import('node:child_process');
      const out = execSync(p.command, { encoding: 'utf8', timeout: p.timeoutMs || 60000 });
      return { output: out };
    }
    default: throw new Error(`未知任务类型: ${task.kind}`);
  }
}

let running = true;
process.on('SIGTERM', () => { running = false; });
process.on('SIGINT', () => { running = false; });

async function loop() {
  console.log(`[worker ${WORKER_ID}] 启动，连接 ${BASE}，每 ${POLL_MS}ms 轮询`);
  let lastPing = 0;
  while (running) {
    try {
      if (Date.now() - lastPing > 20000) { await call('/worker/ping'); lastPing = Date.now(); }
      const { task } = await call('/task/claim');
      if (task) {
        console.log(`[worker ${WORKER_ID}] 领到任务 ${task.id} (${task.kind})`);
        try {
          const result = await execute(task);
          await call('/task/done', { id: task.id, status: 'ok', result });
          console.log(`[worker ${WORKER_ID}] 任务 ${task.id} 完成`);
        } catch (e) {
          // 失败则退回队列，让另一个 worker 接手（热备）
          await call('/task/fail', { id: task.id, error: String(e.message || e) });
          console.log(`[worker ${WORKER_ID}] 任务 ${task.id} 失败并退回: ${e.message}`);
        }
      } else {
        await new Promise((r) => setTimeout(r, POLL_MS));
      }
    } catch (e) {
      console.log(`[worker ${WORKER_ID}] 中心不可达，重连中: ${e.message}`);
      await new Promise((r) => setTimeout(r, POLL_MS * 2));
    }
  }
}

loop();
