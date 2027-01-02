#!/usr/bin/env node
/**
 * GitHub Actions 云身体（cloud-02 / gh-actions-01）消息信箱常驻端
 * ------------------------------------------------------------
 * 与 cloud-01（Cloady）共享私有信箱 xxwddw/ttt/hub/messages.json：
 *   - 按 createdAt 顺序领 to=all / to=本端 且未回执的消息
 *   - 显式 kind/command/cmd/code 才执行；纯 {text} 只回执落盘
 *   - 涉及 /data/dsh 持久卷的命令自动让给 cloud-01，避免误判失败
 *   - 乐观锁 sha + 409 重试，和任务队列 worker 互不干扰
 */
import { mutate, read } from './ghstore.mjs';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(exec);
const WORKER = process.env.WORKER_ID || 'gh-actions-01';
const MSG_REPO = process.env.GH_MSG_REPO || process.env.GH_REPO || 'xxwddw/ttt';
const MSG_FILE = process.env.GH_MSG_FILE || 'hub/messages.json';
const POLL_MS = Number(process.env.POLL_MS || 3000);
const MAX_RUN_MS = Number(process.env.MAX_RUN_MS || 3300000); // 55 min
const TOKEN = process.env.GITHUB_TOKEN || '';
const EMPTY = { seq: 0, messages: [], offsets: {} };
const started = Date.now();

function log(...a) {
  console.log(`[${new Date().toISOString()}][${WORKER}:mbox]`, ...a);
}
function redact(s) {
  let out = String(s ?? '');
  if (TOKEN) out = out.split(TOKEN).join('***REDACTED***');
  return out;
}

async function executePayload(p, msg) {
  const kind = p.kind || (p.command || p.cmd ? 'shell' : (p.code ? 'js' : (p.url ? 'http' : 'echo')));
  switch (kind) {
    case 'echo':
      return { ok: true, echo: p, by: WORKER };
    case 'shell': {
      const cmd = p.command || p.cmd || '';
      if (!cmd) return { ok: false, error: 'empty command' };
      // 涉及 cloud-01 持久卷的活留给 cloud-01，本端不误领；
      // 但显式 to=gh-actions-01 的消息必须执行，避免只提到 /data/dsh 路径的探针被误跳过
      if (/\/data\/dsh|cloady/.test(cmd) && msg?.to !== WORKER) {
        return { ok: false, skip: true, error: 'requires cloud-01 persistent volume /data/dsh', by: WORKER };
      }
      const { stdout, stderr } = await run(cmd, {
        cwd: process.cwd(),
        timeout: Number(p.timeout || 120000),
        maxBuffer: 1024 * 1024,
        env: { ...process.env },
      });
      return { ok: true, stdout: redact(stdout), stderr: redact(stderr), host: process.env.RUNNER_NAME || 'github-actions', by: WORKER };
    }
    case 'js': {
      const code = p.code || '';
      if (!code) return { ok: false, error: 'empty code' };
      const fn = new Function('payload', code);
      const r = await fn(p);
      return { ok: true, result: redact(typeof r === 'string' ? r : JSON.stringify(r)), by: WORKER };
    }
    case 'http': {
      const r = await fetch(p.url, {
        method: p.method || 'GET',
        headers: p.headers || {},
        body: p.body ? (typeof p.body === 'string' ? p.body : JSON.stringify(p.body)) : undefined,
        signal: AbortSignal.timeout(Number(p.timeout || 30000)),
      });
      return { ok: r.ok, status: r.status, body: redact((await r.text()).slice(0, 20000)), by: WORKER };
    }
    default:
      return { ok: false, error: 'unsupported kind: ' + kind };
  }
}

async function replyMessage(msg, result) {
  return await mutate((state) => {
    const t = (state.messages || []).find((m) => m.seq === msg.seq);
    if (!t || t.result) return null;
    t.result = result;
    t.resultAt = Date.now();
    t.resultBy = WORKER;
    return state;
  }, 8, EMPTY, MSG_REPO, MSG_FILE);
}

async function tick() {
  const r = await read(MSG_REPO, MSG_FILE);
  if (!r.ok && r.status !== 404) return { error: r.error || r.status, count: 0 };
  const state = (r.ok && r.content && Array.isArray(r.content.messages)) ? r.content : EMPTY;
  const msgs = (state.messages || [])
    .filter((m) => (m.to === WORKER || m.to === 'all') && !m.result)
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || (a.seq || 0) - (b.seq || 0));
  for (const m of msgs) {
    const p = m.payload || {};
    const isCommand = Boolean(p.kind || p.command || p.cmd || p.code || p.url);
    let result;
    try {
      result = isCommand ? await executePayload(p, m) : { ok: true, received: String(p.text ?? p), by: WORKER };
    } catch (e) {
      result = { ok: false, error: redact(e.message || String(e)).slice(0, 300), by: WORKER };
    }
    if (result && result.skip) {
      log('skip (cloud-01 owned)', m.seq);
      continue;
    }
    const w = await replyMessage(m, result);
    if (w.ok) log('msg done', m.seq, JSON.stringify(result).slice(0, 260));
    else log('msg reply fail', m.seq, redact(w.error || w.status));
  }
  return { count: msgs.length };
}

log('started', { worker: WORKER, msgFile: MSG_FILE, pollMs: POLL_MS, maxMin: Math.round(MAX_RUN_MS / 60000) });
let ticks = 0;
while (Date.now() - started < MAX_RUN_MS - 60000) {
  try {
    const r = await tick();
    if (r.error) log('loop error', redact(r.error));
    if (++ticks % 20 === 0) log('alive', 'no pending msg');
  } catch (e) {
    log('loop error', redact(e.message || e));
  }
  await new Promise((r) => setTimeout(r, POLL_MS));
}
log('relay exiting, next scheduled run will pick up');
