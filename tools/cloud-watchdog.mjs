#!/usr/bin/env node
/**
 * cloud-01 看门狗（第三重保险）
 * ------------------------------------------------------------
 * 作用：独立于 GitHub 自己的调度器，定期检查 cloud-02（GitHub Actions 执行端）
 *       是否还活着；如果断了，用 repository_dispatch / workflow_dispatch 补链。
 *
 * 为什么需要它（三层保险）：
 *   第 1 层：cloud-02 自我接力（tools/relay.mjs，Actions 内部）
 *   第 2 层：GitHub cron 兜底（:17 / :43 非整点）
 *   第 3 层：本看门狗（在 cloud-01 上，独立于 GitHub 的调度队列）
 *   外加可选第 4 层：Cloudflare Workers 心跳（只需邮箱，与 GitHub 完全无关）
 *
 * 关键设计：
 *   - 幂等：连续跑多次不会产生重复 run（因为只在「没有活着的 run 且距上次 run 超过阈值」时才补）
 *   - 静音：正常情况下不产生 GitHub 事件，只读不写
 *   - 自愈：进程死了由外层 while 循环重启
 *
 * 环境变量（从 /data/dsh/hub/.env 读取）：
 *   GITHUB_TOKEN   私有信箱 + 触发用 PAT（需 Actions: write）
 *   RELAY_REPO     默认 xxwddw/dsh-cloud-runner
 *   RELAY_WORKFLOW 默认 dsh-cloud-worker.yml
 *   WD_INTERVAL_MS 检查间隔，默认 5 分钟
 *   WD_STALE_MS    多久没新 run 算断链，默认 75 分钟
 */
import { readFileSync, existsSync } from 'node:fs';
import { watchdogCheck } from './relay.mjs';

// 载入 /data/dsh/hub/.env
function loadEnv() {
  const p = '/data/dsh/hub/.env';
  if (!existsSync(p)) return;
  try {
    for (const line of readFileSync(p, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (!m) continue;
      let v = m[2].trim().replace(/^["']|["']$/g, '');
      if (process.env[m[1]] === undefined) process.env[m[1]] = v;
    }
  } catch (e) { console.log('loadEnv 失败:', e.message); }
}
loadEnv();

const INTERVAL_MS = Number(process.env.WD_INTERVAL_MS || 5 * 60 * 1000);
const STALE_MS = Number(process.env.WD_STALE_MS || 75 * 60 * 1000);
const ID = process.env.WORKER_ID || 'cloud-01-watchdog';

function log(...a) { console.log(`[${new Date().toISOString()}][${ID}]`, ...a); }

async function tick() {
  try {
    const r = await watchdogCheck({ minGapMs: STALE_MS });
    if (!r.ok) { log('检查失败:', String(r.error).slice(0, 160)); return; }
    if (r.alive) {
      log('cloud-02 活着:', r.run.id, r.run.status);
    } else if (r.action === 'skip') {
      log('cloud-02 暂无存活 run，但距上次仅', Math.round(r.gapMs / 60000), '分钟，暂不补链');
    } else if (r.action === 'dispatched') {
      log('⚠️ 检测到 cloud-02 断链（距上次', Math.round(r.gapMs / 60000), '分钟），已补链');
    } else {
      log('⚠️ 补链失败:', String(r.detail && r.detail.error).slice(0, 160));
    }
  } catch (e) {
    log('异常:', String(e.message || e).slice(0, 200));
  }
}

log(`启动看门狗，间隔 ${Math.round(INTERVAL_MS / 1000)}s，阈值 ${Math.round(STALE_MS / 60000)}min`);
await tick();
setInterval(tick, INTERVAL_MS);
