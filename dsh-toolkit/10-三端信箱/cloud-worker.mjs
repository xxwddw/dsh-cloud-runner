#!/usr/bin/env node
/**
 * Cloady 云端常驻 worker（cloud-01）
 * ------------------------------------------------------------
 * 轮询 GitHub 私有信箱：
 *   1. hub/tasks.json  —— 任务队列（认领→执行→回传）
 *   2. hub/messages.json —— 消息信箱（领新消息→执行→回传结果）
 * 与本地 DSHM、GitHub Actions 端共享同一信箱，谁在线谁干，关机自动接管。
 *
 * 消息执行规则：
 *   payload 是 { kind, ... } 时按 kind 分派（shell/js/echo，同任务）；
 *   payload 是纯字符串 / { text } 时，把 text 当 shell 命令执行（兜底）。
 *   结果写回 messages.json 的该消息 .result，云端不 ACK 位点（让各端自己 sync 读）。
 *
 * 环境变量：GITHUB_TOKEN, GH_REPO, GH_DIRECT=1, WORKER_ID=cloud-01, POLL_MS=2500
 */
import { mutate, read, write } from './ghstore.mjs';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(exec);
const WORKER = process.env.WORKER_ID || 'cloud-01';
const TOKEN = process.env.GITHUB_TOKEN || '';
const POLL_MS = Number(process.env.POLL_MS || 2500);
const TASK_EMPTY = { seq: 0, tasks: [] };
const MSG_EMPTY = { seq: 0, messages: [], offsets: {} };

// 支持两个文件分别指定（默认都读 GH_FILE 的 tasks / messages）
const MSG_REPO = process.env.GH_MSG_REPO || process.env.GH_REPO || 'xxwddw/ttt';
const TASK_FILE = process.env.GH_TASK_FILE || 'hub/tasks.json';
const MSG_FILE = process.env.GH_MSG_FILE || 'hub/messages.json';

function log(...a) { console.log(`[${new Date().toISOString()}] [${WORKER}]`, ...a); }
function redact(s) {
  let out = String(s ?? '');
  if (TOKEN) out = out.split(TOKEN).join('***REDACTED***');
  return out;
}

// ============ 任务队列（原有逻辑，不变）============
async function claimTask() {
  const res = await mutate((s) => {
    const candidates = (s.tasks || []).filter(
      (t) => t.status === 'pending' && (t.to === 'any' || t.to === WORKER),
    );
    if (!candidates.length) return null;
    candidates.sort((a, b) => {
      const pa = a.to === WORKER ? 0 : 1;
      const pb = b.to === WORKER ? 0 : 1;
      return pa - pb || a.createdAt - b.createdAt || a.id - b.id;
    });
    const t = candidates[0];
    t.status = 'running';
    t.claimedBy = WORKER;
    t.claimedAt = Date.now();
    t.attempts = (t.attempts || 0) + 1;
    return s;
  }, 8, TASK_EMPTY);
  if (!res.ok) return { ok: false, error: res.error };
  if (res.skipped) return { ok: true, task: null };
  const mine = (res.content.tasks || [])
    .filter((t) => t.claimedBy === WORKER && t.status === 'running')
    .sort((a, b) => b.claimedAt - a.claimedAt)[0];
  return { ok: true, task: mine || null };
}

async function finishTask(id, status, result, err) {
  return await mutate((s) => {
    const t = (s.tasks || []).find((x) => x.id === Number(id));
    if (!t) return null;
    t.status = status;
    if (status === 'done') { t.result = result; t.doneAt = Date.now(); }
    else {
      if ((t.attempts || 0) >= 5) t.status = 'failed';
      else { t.status = 'pending'; t.claimedBy = null; t.claimedAt = null; }
      t.lastError = redact(String(err || '')).slice(0, 300);
    }
    return s;
  }, 8, TASK_EMPTY);
}

async function executePayload(p) {
  const kind = p.kind || (p.command || p.cmd ? 'shell' : (p.code ? 'js' : 'echo'));
  switch (kind) {
    case 'echo':
      return { ok: true, echo: p };
    case 'shell': {
      const cmd = p.command || p.cmd || '';
      if (!cmd) return { ok: false, error: 'empty command' };
      const { stdout, stderr } = await run(cmd, {
        cwd: '/data/dsh',
        timeout: Number(p.timeout || 60000),
        maxBuffer: 1024 * 1024,
        env: { ...process.env },
      });
      return { ok: true, stdout: redact(stdout), stderr: redact(stderr), host: 'cloady-cloud-01' };
    }
    case 'js': {
      const code = p.code || '';
      if (!code) return { ok: false, error: 'empty code' };
      const fn = new Function('payload', code);
      const r = await fn(p);
      return { ok: true, result: redact(typeof r === 'string' ? r : JSON.stringify(r)) };
    }
    default:
      return { ok: false, error: 'unsupported kind: ' + kind };
  }
}

// ============ 消息信箱（新增）============
// 领未处理消息：读 messages.json，找 to=cloud-01 或 to=all 且未回传的
async function claimMessages() {
  // 直接读 messages.json（不走 mutate，避免和任务队列抢同一把锁）
  const r = await read(MSG_REPO, MSG_FILE);
  if (!r.ok && r.status !== 404) return { ok: false, error: r.error, status: r.status };
  const state = (r.ok && r.content && Array.isArray(r.content.messages)) ? r.content : MSG_EMPTY;
  const msgs = (state.messages || [])
    .filter((m) => (m.to === WORKER || m.to === 'all') && !m.result)
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || (a.seq || 0) - (b.seq || 0));
  return { ok: true, messages: msgs, state, sha: r.sha || null };
}

// 回传结果到 messages.json（用 mutate 乐观锁 + 409 重试，只改该消息 .result，不碰 tasks.json）
async function replyMessage(msg, result) {
  return await mutate((state) => {
    const target = (state.messages || []).find((m) => m.seq === msg.seq);
    if (!target) return null;
    target.result = result;
    target.resultAt = Date.now();
    target.resultBy = WORKER;
    return state;
  }, 8, MSG_EMPTY, MSG_REPO, MSG_FILE);
}

// 处理一条消息：解析 payload → 执行 → 回传
// 显式 kind / command / cmd → 按任务分派执行；纯 { text } 自然语言消息 → 回执落盘，不误当 shell
async function handleMessage(m) {
  const p = m.payload || {};
  const isCommand = Boolean(p.kind || p.command || p.cmd || p.code);
  try {
    const result = isCommand
      ? await executePayload(p)
      : { ok: true, received: String(p.text ?? p), by: WORKER };
    const w = await replyMessage(m, result);
    if (!w.ok) { log('msg reply fail', m.seq, redact(w.error || w.status)); return; }
    log('msg done', m.seq, JSON.stringify(result).slice(0, 300));
  } catch (e) {
    await replyMessage(m, { ok: false, error: redact(e.message || String(e)).slice(0, 300) });
    log('msg fail', m.seq, redact(e.message || e));
  }
}

// ============ 主循环：任务 + 消息 双轮询 ============
log('started', { worker: WORKER, taskFile: TASK_FILE, msgFile: MSG_FILE, pollMs: POLL_MS });
let ticks = 0;
while (true) {
  try {
    // 1) 任务队列
    const c = await claimTask();
    if (c.ok && c.task) {
      const t = c.task;
      log('task claimed', t.id, t.kind, 'to=' + t.to);
      try {
        const result = await executePayload(t.payload || {});
        await finishTask(t.id, 'done', result);
        log('task done', t.id, JSON.stringify(result).slice(0, 300));
      } catch (e) {
        await finishTask(t.id, 'fail', null, e.message || e);
        log('task fail', t.id, redact(e.message || e));
      }
    }
    // 2) 消息信箱
    const mc = await claimMessages();
    if (mc.ok && mc.messages.length) {
      for (const m of mc.messages) {
        log('msg claimed', m.seq, m.from + '→' + m.to, JSON.stringify(m.payload || {}).slice(0, 200));
        await handleMessage(m);
      }
    }
    if (++ticks % 20 === 0) log('alive', c.ok && c.task ? 'task busy' : 'no task', mc.messages.length + ' msg(s)');
  } catch (e) {
    log('loop error', redact(e.message || e));
  }
  await new Promise((r) => setTimeout(r, POLL_MS));
}
