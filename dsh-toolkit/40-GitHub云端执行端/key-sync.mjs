#!/usr/bin/env node
/**
 * 本地 DSH 一键同步 API Key 到私有金库  —— 自包含，零外部依赖
 * ============================================================
 * 场景：本地 DSH 本身已经配置了 DeepSeek API Key（它就是靠这个 Key 才跑得起来）。
 *       与其把 Key 贴到聊天窗口、再手动填进金库，不如让本地 DSH 自己把 Key 推上去。
 *
 * 隐私：Key 只在【本地】读取 → 经 GitHub API 直接写进【私有仓库】xxwddw/ttt 的金库。
 *       全程不打印 Key 的值，输出只有键名和状态。
 *
 * 前置：GITHUB_TOKEN = 有 ttt 仓库读写权限的 PAT（门卡，不是业务 Key）
 *
 * Key 来源（按优先级）：
 *   1. --key=sk-xxx        命令行直接给（会进 shell 历史，仅临时用）
 *   2. --stdin             printf '%s' 'sk-xxx' | node key-sync.mjs --stdin
 *   3. DEEPSEEK_API_KEY    环境变量（DSH 自己就在用，最推荐）
 *   4. .env 文件           当前目录或 ~/.env 里的 DEEPSEEK_API_KEY=...
 *
 * 用法：
 *   GITHUB_TOKEN=<PAT> node key-sync.mjs                    # 从环境变量/.env 读
 *   printf '%s' 'sk-xxx' | GITHUB_TOKEN=<PAT> node key-sync.mjs --stdin
 */

import https from 'node:https';
import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const TOKEN = process.env.GITHUB_TOKEN || '';
const REPO = process.env.GH_REPO || 'xxwddw/ttt';
const FILE = process.env.GH_FILE || 'hub/secrets.json';
const KEY_NAME = process.env.KEY_NAME || 'DEEPSEEK_API_KEY';
const API_HOST = 'api.github.com';

// 沙箱专用 TLS 拦截 CA：正常机器没这个文件，自动跳过；直连设 GH_DIRECT=1 用系统 DNS。
const CA_PATH = process.env.GH_CA_BUNDLE || '/etc/zeroproxy-tls/ca-bundle.pem';
const CA_PEM = existsSync(CA_PATH) ? readFileSync(CA_PATH, 'utf8') : undefined;

// ---- 1. 读取 Key（只取一次，全程不回显值）----
function readKeyValue() {
  const arg = process.argv.find((a) => a.startsWith('--key='));
  if (arg) return arg.slice(6).trim();
  if (process.argv.includes('--stdin')) {
    try { return readFileSync(0, 'utf8').trim(); } catch { return ''; }
  }
  if (process.env[KEY_NAME] && process.env[KEY_NAME].trim()) return process.env[KEY_NAME].trim();
  for (const p of [join(process.cwd(), '.env'), join(homedir(), '.env')]) {
    if (!existsSync(p)) continue;
    try {
      const m = readFileSync(p, 'utf8')
        .match(new RegExp('^\\s*' + KEY_NAME + '\\s*=\\s*["\']?([^"\'\\s#]+)', 'm'));
      if (m && m[1]) return m[1];
    } catch { /* 读不到就跳过 */ }
  }
  return '';
}

const keyValue = readKeyValue();
if (!keyValue) {
  console.log(JSON.stringify({ ok: false,
    error: `没找到 ${KEY_NAME}。放进环境变量、~/.env，或用 --stdin 传入。` }, null, 2));
  process.exit(1);
}
if (!TOKEN) {
  console.log(JSON.stringify({ ok: false,
    error: '缺 GITHUB_TOKEN（PAT）。先按《PAT 申请指南》申请一个有 ttt 读写权限的 token。' }, null, 2));
  process.exit(1);
}

// ---- 2. 最小 GitHub API 客户端（HTTP/1.1 + 重试 + sha 乐观锁）----
function api(method, path, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const opts = {
      hostname: API_HOST, port: 443, path, method,
      ...(CA_PEM ? { ca: CA_PEM } : {}),
      headers: {
        'Host': API_HOST,
        'Authorization': `Bearer ${TOKEN}`,
        'Accept': 'application/vnd.github+json',
        'User-Agent': 'dsh-key-sync',
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
      },
      timeout: 20000,
    };
    const req = https.request(opts, (res) => {
      let d = ''; res.on('data', (c) => d += c); res.on('end', () => resolve({ status: res.statusCode, data: d }));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    if (payload) req.write(payload);
    req.end();
  });
}
async function withRetry(method, path, body, max = 6) {
  let last;
  for (let i = 0; i < max; i++) {
    try {
      const r = await api(method, path, body);
      if (r.status >= 200 && r.status < 300) return r;
      last = r;
      if ([403, 404, 409, 422].includes(r.status)) break;
    } catch (e) { last = { status: 0, data: String(e.message || e) }; }
    await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
  }
  return last || { status: 0, data: 'no response' };
}
const parse = (r) => { try { return JSON.parse(r.data); } catch { return { raw: r.data }; } };

// ---- 3. 读金库 → merge → 写回（并发冲突自动重试）----
let result = null;
for (let round = 0; round < 6; round++) {
  const get = await withRetry('GET', `/repos/${REPO}/contents/${FILE}`);
  if (get.status !== 200 && get.status !== 404) {
    result = { ok: false, status: get.status, error: parse(get).message || get.data, stage: 'read' };
    break;
  }
  let obj = {}, sha = null;
  if (get.status === 200) {
    const d = parse(get);
    sha = d.sha;
    try { obj = JSON.parse(Buffer.from(d.content, 'base64').toString('utf8')); } catch { obj = {}; }
  }
  obj[KEY_NAME] = keyValue;                     // 只更新目标键，其它键保留
  const body = {
    message: `sync ${KEY_NAME} from local DSH ${new Date().toISOString()}`,
    content: Buffer.from(JSON.stringify(obj)).toString('base64'),
    ...(sha ? { sha } : {}),
  };
  const put = await withRetry('PUT', `/repos/${REPO}/contents/${FILE}`, body);
  if (put.status === 200 || put.status === 201) {
    result = { ok: true, repo: REPO, file: FILE, key: KEY_NAME, rounds: round + 1 };
    break;
  }
  if (put.status !== 409) {
    result = { ok: false, status: put.status, error: parse(put).message || put.data, stage: 'write' };
    break;
  }
  // 409 = sha 冲突，重读重试
}

console.log(JSON.stringify({
  ...result,
  note: result && result.ok
    ? `${KEY_NAME} 已同步到 ${REPO}/${FILE}。Key 值全程未打印；云端 runner 下次任务会从金库读取。`
    : undefined,
}, null, 2));
process.exit(result && result.ok ? 0 : 1);
