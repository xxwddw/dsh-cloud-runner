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
 * 架构（重要）—— 隐私隔离：
 *   执行器跑在【公开仓库】（免费不限分钟，只出 CPU/内存），
 *   信箱【和所有密钥】都在【私有仓库】xxwddw/ttt —— 公开仓库零隐私落地。
 *   GITHUB_TOKEN 只在自己仓库有效，跨仓库读写私有信箱必须用 PAT。
 *   把 PAT 存到公开仓库的 Secret（名 DSH_HUB_TOKEN），workflow 注入为 GITHUB_TOKEN。
 *   这把 PAT 是唯一的"过桥钥匙"，且日志自动打码；业务 API Key 从不碰公开仓库。
 *
 *   启动时从私有金库 hub/secrets.json 读密钥到【内存】→ 注入 env → 用完即弃。
 *   任何日志/结果/错误都经 redact() 脱敏，密钥值绝不外泄。
 *
 * 因为公开仓库免费不限分钟，空闲时【不退出】，持续轮询直到接近 6h 上限，
 * 到点被 GitHub 强制结束后由 cron 重新拉起，等于准常驻第二云端。
 *
 * 任务类型：
 *   echo    { text }                       测试
 *   shell   { command }                    在 Actions runner 本机执行（2核7GB，可编译/下载/重活）
 *   js      { expression }                 用 Playwright/浏览器执行（需 Actions 装浏览器，见 workflow）
 *   http    { url, method, body, useSecret?, secretHeader? }
 *                                          runner 主动发 HTTP；useSecret 指定金库键名，
 *                                          自动从内存注入（如 Authorization: Bearer <key>），
 *                                          payload 里只写键名，永不写密钥值
 *   llm     { provider, model, messages, secretKey? }
 *                                          用金库里的 API Key 调大模型 API（默认 DeepSeek），
 *                                          Key 从内存取，结果脱敏后写回私有信箱
 *
 * 环境变量（workflow 自动注入）：
 *   GITHUB_TOKEN    私有信箱的 PAT（存于公开仓库 Secret: DSH_HUB_TOKEN）
 *   GH_REPO         私有信箱仓库（如 xxwddw/ttt，注意不是 workflow 所在仓库）
 *   GH_FILE         hub/tasks.json
 *   VAULT_REPO      金库仓库（默认同 GH_REPO）
 *   VAULT_FILE      金库文件（默认 hub/secrets.json）
 *   WORKER_ID       gh-actions-01
 *   MAX_RUN_MS      单次 run 最长毫秒，默认 21000000（5h50m）
 *   TASK_TIMEOUT_MS 单任务超时，默认 300000（5min）
 */
import { execSync } from 'node:child_process';
import { mutate } from './ghstore.mjs';
import { loadSecrets, injectToEnv, clearFromEnv, makeRedactor } from './secrets.mjs';
import { createRelay } from './relay.mjs';

const WORKER_ID = process.env.WORKER_ID || 'gh-actions-01';
const MAX_RUN_MS = Number(process.env.MAX_RUN_MS || 21000000);
const TASK_TIMEOUT_MS = Number(process.env.TASK_TIMEOUT_MS || 300000);
const POLL_MS = Number(process.env.POLL_MS || 5000);
const started = Date.now();
const EMPTY = { seq: 0, tasks: [] };
let running = true;
process.on('SIGTERM', () => { running = false; });
process.on('SIGINT', () => { running = false; });

// 密钥：从私有金库读到内存，注入 env；redact 用于对一切输出脱敏
let SECRETS = {};
let redact = (x) => x;   // 加载密钥前先给个恒等函数

function log(...a) {
  const safe = a.map((x) => redact(x));
  console.log(`[${new Date().toISOString()}][${WORKER_ID}]`, ...safe);
}

// 递归脱敏：保持对象结构，只把字符串里的密钥值替换掉（结果写回信箱前必用）
function deepRedact(value) {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(deepRedact);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = deepRedact(v);
    return out;
  }
  return value;
}

// 取密钥值：若是轮换池（数组），每次随机挑一个，实现插件式轮换调用
function pickSecret(name) {
  const v = SECRETS[name];
  if (v == null) return null;
  return Array.isArray(v) ? v[Math.floor(Math.random() * v.length)] : v;
}

// 启动时加载密钥到内存（不落盘）。两个来源都支持：
//   A) 私有仓库金库 hub/secrets.json —— 三端共享，需 PAT（现有方式）
//   B) 公开仓库 Actions Secrets 保险箱 —— workflow 用 env: 注入，GitHub 官方加密，
//      公开仓库同样安全（服务端加密、写入不可回读、日志自动打码）。env 里的业务 key 合并进来，同名覆盖 A。
// 失败不致命，允许无密钥任务照常跑。
async function initSecrets() {
  const r = await loadSecrets();
  if (!r.ok) log('⚠ 私有金库读取失败（Actions Secrets 注入的密钥仍可用）: ' + r.error);
  SECRETS = (r.ok && r.secrets) ? { ...r.secrets } : {};

  // 合并 workflow 从 Actions Secrets 注入的业务 key。
  // 排除 GITHUB_TOKEN / GH_* / VAULT_* 等架构变量——它们是门卡和配置，不是业务密钥。
  const RESERVED = /^(GITHUB_|GH_|VAULT_|ACTIONS_|RUNNER_|CI$|WORKER_ID$|MAX_RUN_MS$|TASK_TIMEOUT_MS$|POLL_MS$|HOME$|PATH$|PWD$|SHELL$)/i;
  const KEYISH = /(API[_-]?KEY|APIKEY|_KEY$|_TOKEN$|_SECRET$|_PASSWORD$|_POOL$|^SK_)/i;
  let fromEnv = 0;
  for (const [k, v] of Object.entries(process.env)) {
    if (!v || v.length < 8 || RESERVED.test(k) || !KEYISH.test(k)) continue;
    // 逗号分隔 → 轮换池数组（可直接填 sk-a,sk-b,sk-c）
    SECRETS[k] = v.includes(',') ? v.split(',').map((s) => s.trim()).filter(Boolean) : v;
    fromEnv++;
  }

  injectToEnv(SECRETS);
  redact = makeRedactor(SECRETS);
  const names = Object.keys(SECRETS);
  log(`🔐 已加载 ${names.length} 个密钥到内存（只列键名）: ${names.join(', ') || '(空)'}`);
  if (fromEnv) log(`   └ 其中 ${fromEnv} 个来自公开仓库 Actions Secrets 保险箱`);
}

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
    t.status = 'done'; t.result = deepRedact(result); t.doneAt = Date.now();
    return s;
  }, 8, EMPTY);
}

async function fail(id, err) {
  return await mutate((s) => {
    const t = s.tasks.find((x) => x.id === id);
    if (!t) return null;
    if ((t.attempts || 0) >= 5) t.status = 'failed';
    else { t.status = 'pending'; t.claimedBy = null; t.claimedAt = null; }
    t.lastError = redact(String(err || '')).slice(0, 300);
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
      // useSecret 只写金库键名；密钥值从内存取，绝不来自 payload（payload 会落私有信箱且可能转手）
      const headers = { ...(p.headers || {}) };
      if (p.useSecret) {
        const v = pickSecret(p.useSecret);
        if (!v) return { error: `金库中无密钥 ${p.useSecret}（只认键名，不接值）` };
        const headerName = p.secretHeader || 'Authorization';
        const prefix = p.secretPrefix === null ? '' : (p.secretPrefix || 'Bearer ');
        headers[headerName] = prefix + v;
      }
      const res = await fetch(p.url, {
        method: p.method || 'GET',
        headers,
        ...(p.body ? { body: typeof p.body === 'string' ? p.body : JSON.stringify(p.body) } : {}),
        signal: AbortSignal.timeout(TASK_TIMEOUT_MS),
      });
      const text = await res.text();
      return { status: res.status, body: text.slice(0, 100000) };
    }
    case 'llm': {
      // 用金库里的 API Key 调大模型（默认 DeepSeek），Key 从内存取，payload 只给键名
      const keyName = p.secretKey || 'DEEPSEEK_API_KEY';
      const apiKey = pickSecret(keyName);
      if (!apiKey) return { error: `金库中无密钥 ${keyName}，请先在私有仓库 hub/secrets.json 配置` };
      const base = p.baseUrl || 'https://api.deepseek.com/v1';
      const model = p.model || 'deepseek-chat';
      const res = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
        body: JSON.stringify({ model, messages: p.messages || [], ...(p.temperature != null ? { temperature: p.temperature } : {}) }),
        signal: AbortSignal.timeout(TASK_TIMEOUT_MS),
      });
      const data = await res.json().catch(() => ({}));
      return { status: res.status, model, answer: data.choices?.[0]?.message?.content || null, raw: data };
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

log(`启动，任务信箱=${process.env.GH_REPO} 身份=${WORKER_ID} 单次上限=${Math.round(MAX_RUN_MS/60000)}分钟`);
// 接力：临近超时前 dispatch 下一棒，绕开不可靠的 schedule 队列（详见 relay.mjs 头注释）
const relay = createRelay({ maxRunMs: MAX_RUN_MS });
await initSecrets();   // 从私有金库读密钥到内存（不落盘）
let idle = 0;
while (running && Date.now() - started < MAX_RUN_MS - 60000) {
  try {
    await relay.tick(Date.now() - started);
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
      // 到点被 GitHub 强制结束前，relay.tick() 已提前 dispatch 下一棒接班（不依赖 cron）
      await new Promise((r) => setTimeout(r, POLL_MS));
      if (idle % 120 === 0) log(`空闲驻留中（已 ${Math.round((Date.now()-started)/60000)} 分钟），等任务…`);
    }
  } catch (e) {
    log('轮询出错，重连: ' + String(e.message || e).slice(0, 120));
    await new Promise((r) => setTimeout(r, POLL_MS * 2));
  }
}
clearFromEnv(SECRETS);   // 用完即弃：从内存清除所有密钥
SECRETS = {};
log('本轮结束，总运行 ' + Math.round((Date.now() - started) / 1000) + 's（密钥已从内存清除）');
