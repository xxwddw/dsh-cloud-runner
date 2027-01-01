#!/usr/bin/env node
/**
 * GitHub 仓库当"永不停机信箱" —— 零依赖存储适配器
 * ------------------------------------------------------------
 * 为什么用 GitHub：仓库文件 7x24 在线、免费、不会被休眠。
 * 两端（本地 DSHM / 云端 DSH / 沙箱）谁都能读写同一个 JSON 文件，
 * 实现"关机期间发的消息，开机按发送时间补齐"。
 *
 * 环境限制适配：本沙箱里 api.github.com 的 HTTP/2 被拦，
 * 所以用 HTTP/1.1 + --resolve 到 github.com 的 IP + 重试。
 * Node 版用 http.request 手动指定 host/header 绕过。
 *
 * 前置：GITHUB_TOKEN 需勾选 Contents: read and write（只读会 403）
 *   GITHUB_TOKEN       token
 *   GH_REPO            owner/repo，如 xxwddw/ttt
 *   GH_FILE            仓库内文件路径，如 hub/messages.json
 */
import https from 'node:https';
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

// CA 适配：本沙箱有 zeroproxy TLS 拦截，Node 必须显式加载系统 CA bundle 才能连 GitHub。
// 正常环境（GitHub Actions / 普通机器）没有这个文件，自动跳过，不影响直连。
const CA_PATH = process.env.GH_CA_BUNDLE || '/etc/zeroproxy-tls/ca-bundle.pem';
const CA_PEM = existsSync(CA_PATH) ? readFileSync(CA_PATH, 'utf8') : undefined;

const TOKEN = process.env.GITHUB_TOKEN || '';
const REPO = process.env.GH_REPO || 'xxwddw/ttt';
const FILE = process.env.GH_FILE || 'hub/messages.json';
const API_HOST = 'api.github.com';

// 连接模式：
//   本沙箱里 api.github.com 的 HTTP/2 被拦，需要 resolve 到 github.com 的 IP + HTTP/1.1
//   GitHub Actions / 正常网络环境能直连 api.github.com，设 GH_DIRECT=1 即可
//   GH_API_IP=<ip> 可手动指定 IP（最高优先级）
function resolveIP() {
  if (process.env.GH_API_IP) return process.env.GH_API_IP;   // 手动指定优先
  if (process.env.GH_DIRECT === '1') return '';              // 直连模式：用系统正常 DNS
  try {
    return execFileSync('getent', ['ahostsv4', 'github.com'], { encoding: 'utf8' })
      .split('\n')[0].trim().split(/\s+/)[0];
  } catch { return ''; }
}
const IP = resolveIP();

function api(method, path, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const opts = {
      hostname: IP || API_HOST,
      port: 443,
      path,
      method,
      servername: API_HOST,          // SNI 用真域名
      ...(CA_PEM ? { ca: CA_PEM } : {}),   // 沙箱 TLS 拦截需显式 CA；正常环境为 undefined
      headers: {
        'Host': API_HOST,
        'Authorization': `Bearer ${TOKEN}`,
        'Accept': 'application/vnd.github+json',
        'User-Agent': 'dsh-hub',
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
      },
      timeout: 20000,
    };
    const req = https.request(opts, (res) => {
      let data = '';
      res.on('data', (c) => data += c);
      res.on('end', () => resolve({ status: res.statusCode, data }));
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
      // 403/404/422 是业务错误，不重试
      if ([403, 404, 409, 422].includes(r.status)) break;
    } catch (e) { last = { status: 0, data: String(e.message || e) }; }
    await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
  }
  return last || { status: 0, data: 'no response' };
}

function parse(r) {
  try { return JSON.parse(r.data); } catch { return { raw: r.data }; }
}

// 读文件（返回内容 + sha）—— 支持指定仓库/路径（金库读 secrets.json 时用）
export async function read(repo = REPO, file = FILE) {
  const r = await withRetry('GET', `/repos/${repo}/contents/${file}`);
  const d = parse(r);
  if (r.status !== 200) return { ok: false, status: r.status, error: d.message || r.data };
  return { ok: true, sha: d.sha, content: JSON.parse(Buffer.from(d.content, 'base64').toString('utf8')) };
}

// 读任意路径（rename 语义更清晰，供 secrets.mjs 调用）
export async function readPath(repo, file) {
  return await read(repo, file);
}

// 写文件（带 sha 乐观锁，冲突自动重试）—— 可指定仓库/路径，默认沿用 GH_REPO/GH_FILE
export async function write(content, repo = REPO, file = FILE) {
  let cur = await read(repo, file);
  const body = {
    message: `dsh-hub update ${new Date().toISOString()}`,
    content: Buffer.from(JSON.stringify(content)).toString('base64'),
  };
  if (cur.ok) body.sha = cur.sha; // 有旧文件则带 sha 更新，否则新建
  const r = await withRetry('PUT', `/repos/${repo}/contents/${file}`, body);
  const d = parse(r);
  if (r.status !== 200 && r.status !== 201) {
    return { ok: false, status: r.status, error: d.message || r.data };
  }
  return { ok: true, sha: d.content?.sha || body.sha };
}

// 原子修改：read → fn(state) → write，冲突(409)自动重试整轮。
// 三端并发认领任务时靠它保证不会有两个端领到同一个任务。
// 可指定仓库/路径（如消息信箱 hub/messages.json），默认沿用 GH_REPO/GH_FILE。
export async function mutate(fn, maxRounds = 8, initial = {}, repo = REPO, file = FILE) {
  for (let i = 0; i < maxRounds; i++) {
    const cur = await read(repo, file);
    // 文件不存在（首次）→ 用初始空状态起步，不写 sha（新建）
    if (!cur.ok && cur.status === 404) {
      cur.ok = true; cur.content = JSON.parse(JSON.stringify(initial)); cur.sha = null;
    }
    if (!cur.ok) return { ok: false, status: cur.status, error: cur.error, stage: 'read' };
    const next = fn(cur.content);
    if (next === null || next === false) return { ok: true, skipped: true, content: cur.content };
    const body = {
      message: `dsh-hub mutate ${new Date().toISOString()}`,
      content: Buffer.from(JSON.stringify(next)).toString('base64'),
      ...(cur.sha ? { sha: cur.sha } : {}),   // 无 sha = 新建文件
    };
    const r = await withRetry('PUT', `/repos/${repo}/contents/${file}`, body);
    if (r.status === 200 || r.status === 201) {
      return { ok: true, content: next, rounds: i + 1 };
    }
    // 409 = sha 冲突（别端先写了），重新 read 再试；其它错误直接失败
    if (r.status !== 409) {
      const d = parse(r);
      return { ok: false, status: r.status, error: d.message || r.data, stage: 'write' };
    }
    await new Promise((res) => setTimeout(res, 300 * (i + 1)));
  }
  return { ok: false, error: 'mutate: 冲突重试次数用尽', stage: 'write' };
}

// CLI（仅当本文件被直接运行时执行，被 import 时不执行）
import { fileURLToPath } from 'node:url';
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === 'read') {
    const r = await read();
    console.log(JSON.stringify(r, null, 2));
  } else if (cmd === 'write') {
    const r = await write(JSON.parse(arg || '{}'));
    console.log(JSON.stringify(r, null, 2));
  } else {
    console.log('用法: GITHUB_TOKEN=xxx GH_REPO=owner/repo GH_FILE=path node ghstore.mjs <read|write> [json]');
  }
}
