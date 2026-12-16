#!/usr/bin/env node
/**
 * 通过 GitHub Contents API 把本地文件批量推送到仓库（绕过被拦的 git 协议）。
 * 用法: GITHUB_TOKEN=xxx node push-repo.mjs <owner/repo> <本地根目录> <文件1> [文件2 ...]
 * 文件用相对路径，仓库内保持相同相对路径。
 */
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, relative } from 'node:path';

const TOKEN = process.env.GITHUB_TOKEN || '';
const HOST = 'api.github.com';
function resolveIP() {
  if (process.env.GH_API_IP) return process.env.GH_API_IP;
  if (process.env.GH_DIRECT === '1') return '';
  try { return execFileSync('getent', ['ahostsv4', 'github.com'], { encoding: 'utf8' }).split('\n')[0].trim().split(/\s+/)[0]; }
  catch { return ''; }
}
const IP = resolveIP();

function api(method, path, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const opts = {
      hostname: IP || HOST, port: 443, path, method, servername: HOST,
      headers: {
        Host: HOST, Authorization: `Bearer ${TOKEN}`,
        Accept: 'application/vnd.github+json', 'User-Agent': 'dsh-push',
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
      },
      timeout: 25000,
    };
    const req = https.request(opts, (res) => {
      let d = ''; res.on('data', (c) => d += c); res.on('end', () => resolve({ status: res.statusCode, data: d }));
    });
    req.on('error', reject); req.on('timeout', () => req.destroy(new Error('timeout')));
    if (payload) req.write(payload); req.end();
  });
}
async function retry(method, path, body, max = 6) {
  let last;
  for (let i = 0; i < max; i++) {
    try {
      const r = await api(method, path, body);
      if (r.status >= 200 && r.status < 300) return r;
      last = r;
      if ([403, 404, 409, 422].includes(r.status)) break;
    } catch (e) { last = { status: 0, data: String(e.message || e) }; }
    await new Promise((r) => setTimeout(r, 1200 * (i + 1)));
  }
  return last || { status: 0, data: 'no response' };
}
async function getSha(repo, path) {
  const r = await retry('GET', `/repos/${repo}/contents/${path}`);
  if (r.status === 200) { try { return JSON.parse(r.data).sha; } catch {} }
  return null;
}

const [repo, root, ...files] = process.argv.slice(2);
if (!repo || !root || !files.length) {
  console.log('用法: GITHUB_TOKEN=xxx node push-repo.mjs <owner/repo> <本地根目录> <相对文件路径...>');
  process.exit(1);
}
for (const f of files) {
  const local = join(root, f);
  let content;
  try { content = readFileSync(local); } catch (e) { console.log(`跳过 ${f}: 读不到 (${e.message})`); continue; }
  const b64 = content.toString('base64');
  const sha = await getSha(repo, f);
  const body = {
    message: `dsh push ${f} ${new Date().toISOString()}`,
    content: b64,
    ...(sha ? { sha } : {}),
  };
  const r = await retry('PUT', `/repos/${repo}/contents/${f}`, body);
  const ok = r.status === 200 || r.status === 201;
  let msg = '';
  try { const d = JSON.parse(r.data); msg = d.message || ''; } catch { msg = r.data.slice(0, 100); }
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${f} (HTTP ${r.status}) ${ok ? '' : msg}`);
}
