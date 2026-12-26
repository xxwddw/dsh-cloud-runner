#!/usr/bin/env node
/**
 * Cloady 云端常驻 worker（cloud-01）
 * ------------------------------------------------------------
 * 轮询 GitHub 私有信箱 hub/tasks.json，认领任务、执行、回传结果。
 * 与 GitHub Actions 端（gh-actions-01）、本地 DSHM 端共享同一队列，
 * 乐观锁防重复，谁在线谁干活，关机自动由另一端接管。
 *
 * 环境变量：GITHUB_TOKEN, GH_REPO, GH_FILE, GH_DIRECT=1, WORKER_ID=cloud-01
 */
import { mutate } from './ghstore.mjs';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(exec);
const WORKER = process.env.WORKER_ID || 'cloud-01';
const TOKEN = process.env.GITHUB_TOKEN || '';
const POLL_MS = Number(process.env.POLL_MS || 2500);
const EMPTY = { seq: 0, tasks: [] };

function log(...a) { console.log(`[${new Date().toISOString()}] [${WORKER}]`, ...a); }
function redact(s) {
  let out = String(s ?? '');
  if (TOKEN) out = out.split(TOKEN).join('***REDACTED***');
  return out;
}

async function claim() {
  const res = await mutate((s) => {
    const candidates = s.tasks.filter(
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
  }, 8, EMPTY);
  if (!res.ok) return { ok: false, error: res.error };
  if (res.skipped) return { ok: true, task: null };
  const mine = res.content.tasks
    .filter((t) => t.claimedBy === WORKER && t.status === 'running')
    .sort((a, b) => b.claimedAt - a.claimedAt)[0];
  return { ok: true, task: mine || null };
}

async function finish(id, status, result, err) {
  return await mutate((s) => {
    const t = s.tasks.find((x) => x.id === Number(id));
    if (!t) return null;
    t.status = status;
    if (status === 'done') { t.result = result; t.doneAt = Date.now(); }
    else {
      if ((t.attempts || 0) >= 5) t.status = 'failed';
      else { t.status = 'pending'; t.claimedBy = null; t.claimedAt = null; }
      t.lastError = redact(String(err || '')).slice(0, 300);
    }
    return s;
  }, 8, EMPTY);
}

async function execute(t) {
  const p = t.payload || {};
  switch (t.kind) {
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
      return { ok: false, error: 'unsupported kind: ' + t.kind };
  }
}

log('started', { worker: WORKER, repo: process.env.GH_REPO, file: process.env.GH_FILE, pollMs: POLL_MS });
let ticks = 0;
while (true) {
  try {
    const c = await claim();
    if (!c.ok) log('claim error', c.error);
    else if (c.task) {
      const t = c.task;
      log('claimed', t.id, t.kind, 'to=' + t.to, 'from=' + t.from);
      try {
        const result = await execute(t);
        await finish(t.id, 'done', result);
        log('done', t.id, JSON.stringify(result).slice(0, 300));
      } catch (e) {
        await finish(t.id, 'fail', null, e.message || e);
        log('fail', t.id, redact(e.message || e));
      }
    } else if (++ticks % 20 === 0) {
      log('alive, no tasks');
    }
  } catch (e) {
    log('loop error', redact(e.message || e));
  }
  await new Promise((r) => setTimeout(r, POLL_MS));
}
