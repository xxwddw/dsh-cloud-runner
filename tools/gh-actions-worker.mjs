#!/usr/bin/env node
/**
 * GitHub Actions 云端执行端（第二个云端）
 * ------------------------------------------------------------
 * 跑在 GitHub Actions 的 2核/7GB runner 上。一次 run 内循环领任务执行，
 * 直到没有任务或接近时间上限（默认 5 小时 50 分，给 6h 上限留余量）。
 *
 * 它与本地 DSHM、Cloady 云端 DSH 连同一个 GitHub 任务队列，
 * 三端互为热备：谁在线谁领，一端关机另一端接手。
 *
 * 架构（重要）：执行器跑在【公开仓库】（免费不限分钟），但信箱在【私有仓库】。
 *   GITHUB_TOKEN 只在自己仓库有效，跨仓库读写私有信箱必须用 PAT。
 *   把 PAT 存到公开仓库的 Secret（名 DSH_HUB_TOKEN），workflow 注入为 GITHUB_TOKEN。
 *   GH_REPO 指向私有信箱仓库（与 workflow 所在仓库不同）——两者解耦。
 *
 * 因为公开仓库免费不限分钟，空闲时【不退出】，持续轮询直到接近 6h 上限，
 * 到点被 GitHub 强制结束后由 cron 重新拉起，等于准常驻第二云端。
 *
 * 任务类型：
 *   echo    { text }                       测试
 *   shell   { command }                    在 Actions runner 本机执行（2核7GB，可编译/下载/重活）
 *   js      { expression }                 用 Playwright/浏览器执行（需 Actions 装浏览器，见 workflow）
 *   http    { url, method, body }          runner 主动发 HTTP（能访问外网，绕开本地网络限制）
 *
 * 环境变量（workflow 自动注入）：
 *   GITHUB_TOKEN    私有信箱的 PAT（存于公开仓库 Secret: DSH_HUB_TOKEN）
 *   GH_REPO         私有信箱仓库（如 xxwddw/ttt，注意不是 workflow 所在仓库）
 *   GH_FILE         hub/tasks.json
 *   WORKER_ID       gh-actions-01
 *   MAX_RUN_MS      单次 run 最长毫秒，默认 21000000（5h50m）
 *   TASK_TIMEOUT_MS 单任务超时，默认 300000（5min）
 */
import { execSync } from 'node:child_process';
import { read } from './ghstore.mjs';
import { mutate } from './ghstore.mjs';

const WORKER_ID = process.env.WORKER_ID || 'gh-actions-01';
const MAX_RUN_MS = Number(process.env.MAX_RUN_MS || 21000000);
const TASK_TIMEOUT_MS = Number(process.env.TASK_TIMEOUT_MS || 300000);
const POLL_MS = Number(process.env.POLL_MS || 5000);
const started = Date.now();
const EMPTY = { seq: 0, tasks: [] };
let running = true;
process.on('SIGTERM', () => { running = false; });
process.on('SIGINT', () => { running = false; });

function log(...a) { console.log(`[${new Date().toISOString()}][${WORKER_ID}]`, ...a); }

// 领一个任务（复用 taskhub 的原子认领逻辑，内联避免 import 时执行 CLI）
async function claim() {
  const res = await mutate((s) => {
    const c = s.tasks.filter((t) => t.status === 'pending' && (t.to === 'any' || t.to === WORKER_ID || WORKER_ID.startsWith(t.to + '-')));
    if (!c.length) return null;
    c.sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
    const t = c[0];
    t.status = 'running'; t.claimedBy = WORKER_ID; t.claimedAt = Date.now();
    t.attempts = (t.attempts || 0) + 1;
    return s;
  }, 8, EMPTY);
  if (!res.ok) throw new Error('claim 失败: ' + res.error);
  if (res.skipped) return null;
  return res.content.tasks.filter((t) => t.claimedBy === WORKER_ID && t.status === 'running')
    .sort((a, b) => b.claimedAt - a.claimedAt)[0] || null;
}

async function done(id, result) {
  return await mutate((s) => {
    const t = s.tasks.find((x) => x.id === id);
    if (!t) return null;
    t.status = 'done'; t.result = result; t.doneAt = Date.now();
    return s;
  }, 8, EMPTY);
}

async function fail(id, err) {
  return await mutate((s) => {
    const t = s.tasks.find((x) => x.id === id);
    if (!t) return null;
    if ((t.attempts || 0) >= 5) t.status = 'failed';
    else { t.status = 'pending'; t.claimedBy = null; t.claimedAt = null; }
    t.lastError = String(err || '').slice(0, 300);
    return s;
  }, 8, EMPTY);
}

async function execute(task) {
  const p = task.payload || {};
  switch (task.kind) {
    case 'echo':
      return { echoed: p.text, by: WORKER_ID, runner: process.env.RUNNER_OS || 'linux' };
    case 'shell':
      return { output: execSync(p.command, { encoding: 'utf8', timeout: TASK_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024 }) };
    case 'http': {
      const res = await fetch(p.url, {
        method: p.method || 'GET',
        headers: p.headers || {},
        ...(p.body ? { body: typeof p.body === 'string' ? p.body : JSON.stringify(p.body) } : {}),
        signal: AbortSignal.timeout(TASK_TIMEOUT_MS),
      });
      const text = await res.text();
      return { status: res.status, body: text.slice(0, 100000) };
    }
    case 'js': {
      // 若 workflow 装了 chromium，可用 Playwright 执行；没装则给出清晰提示
      try {
        const { chromium } = await import('playwright');
        const browser = await chromium.launch({ headless: true });
        const page = await browser.newPage();
        const value = await page.evaluate((expr) => eval(expr), p.expression);
        await browser.close();
        return { result: value };
      } catch (e) {
        return { error: 'JS 任务需要 Actions 装 playwright+chromium（见 workflow 注释）: ' + String(e.message || e).slice(0, 200) };
      }
    }
    default:
      throw new Error('未知任务类型: ' + task.kind);
  }
}

log(`启动，仓库=${process.env.GH_REPO} 身份=${WORKER_ID} 单次上限=${Math.round(MAX_RUN_MS/60000)}分钟`);
let idle = 0;
while (running && Date.now() - started < MAX_RUN_MS - 60000) {
  try {
    const task = await claim();
    if (task) {
      idle = 0;
      log(`领到任务 #${task.id} (${task.kind}) from=${task.from}`);
      try {
        const result = await execute(task);
        await done(task.id, result);
        log(`任务 #${task.id} 完成`);
      } catch (e) {
        await fail(task.id, String(e.message || e));
        log(`任务 #${task.id} 失败退回: ${e.message}`);
      }
    } else {
      idle++;
      // 公开仓库免费不限分钟：空闲不退出，持续驻留直到接近 6h 上限
      // （到点被 GitHub 强制结束后由 cron 重新拉起，等于准常驻）
      await new Promise((r) => setTimeout(r, POLL_MS));
      if (idle % 120 === 0) log(`空闲驻留中（已 ${Math.round((Date.now()-started)/60000)} 分钟），等任务…`);
    }
  } catch (e) {
    log('轮询出错，重连: ' + String(e.message || e).slice(0, 120));
    await new Promise((r) => setTimeout(r, POLL_MS * 2));
  }
}
log('本轮结束，总运行 ' + Math.round((Date.now() - started) / 1000) + 's');
