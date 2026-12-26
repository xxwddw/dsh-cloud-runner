#!/usr/bin/env node
/**
 * C 类秒级控制端点 —— 常驻 HTTP 远程执行服务（零依赖，Node 内置模块）
 *
 * 原理：GitHub Actions 无入站端口、按任务触发，只能分钟级；
 *       本服务跑在一个常驻 + 公网可达的节点上，带 Bearer 鉴权，
 *       本地/DSHM 发一条 HTTP 请求即可秒级执行 shell / js / http 并拿回结果。
 *
 * 环境变量：
 *   CONTROL_TOKEN   必填，Bearer 鉴权密钥（绝不要写进公开仓库/代码/日志）
 *   CONTROL_PORT    默认 8788
 *   CONTROL_HOST    默认 0.0.0.0
 *   REDACT_VALUES   可选，逗号分隔的敏感值，输出里会被替换成 ***REDACTED***
 *   EXEC_MAX_MS     单条命令最大超时，默认 60000，上限 300000
 *   MAX_BODY        请求体上限字节，默认 1048576 (1MB)
 */
import http from 'node:http';
import { exec } from 'node:child_process';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import crypto from 'node:crypto';

const pExec = promisify(exec);
const pExecFile = promisify(execFile);
const TOKEN = process.env.CONTROL_TOKEN || '';
const PORT = Number(process.env.CONTROL_PORT || 8788);
const HOST = process.env.CONTROL_HOST || '0.0.0.0';
const MAX_MS = Math.min(300000, Number(process.env.EXEC_MAX_MS || 60000));
const MAX_BODY = Number(process.env.MAX_BODY || 1048576);
const STARTED = Date.now();

// 脱敏值：来自 REDACT_VALUES，长值优先替换，避免短值先命中
const REDACT = (process.env.REDACT_VALUES || '')
  .split(',')
  .map((s) => s.trim())
  .filter((s) => s.length >= 4)
  .sort((a, b) => b.length - a.length);

function redact(text) {
  let out = String(text ?? '');
  for (const v of REDACT) out = out.split(v).join('***REDACTED***');
  return out;
}

function authOk(req) {
  if (!TOKEN) return false;
  const h = req.headers.authorization || '';
  const got = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  if (got.length !== TOKEN.length) return false;
  return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(TOKEN));
}

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let n = 0;
    const chunks = [];
    req.on('data', (c) => {
      n += c.length;
      if (n > MAX_BODY) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { reject(new Error('invalid JSON')); }
    });
    req.on('error', reject);
  });
}

async function runShell(command, timeoutMs) {
  const ms = Math.min(MAX_MS, Math.max(1000, Number(timeoutMs) || MAX_MS));
  const t0 = Date.now();
  try {
    const { stdout, stderr } = await pExec(String(command), {
      timeout: ms, maxBuffer: 4 * 1024 * 1024, cwd: os.homedir(),
    });
    return { ok: true, stdout: redact(stdout), stderr: redact(stderr), exitCode: 0, durationMs: Date.now() - t0 };
  } catch (e) {
    return {
      ok: !e.killed && e.code === 0,
      stdout: redact(e.stdout || ''),
      stderr: redact(e.stderr || e.message || ''),
      exitCode: typeof e.code === 'number' ? e.code : (e.killed ? 124 : 1),
      durationMs: Date.now() - t0,
    };
  }
}

async function runHttp(p) {
  const t0 = Date.now();
  const url = String(p.url || '');
  if (!/^https?:\/\//i.test(url)) return { ok: false, error: 'url 必须是 http(s) 地址' };
  const method = String(p.method || 'GET').toUpperCase();
  const timeout = Math.min(MAX_MS, Number(p.timeoutMs) || 30000);
  try {
    const r = await fetch(url, {
      method,
      headers: p.headers || {},
      body: p.body !== undefined ? (typeof p.body === 'string' ? p.body : JSON.stringify(p.body)) : undefined,
      signal: AbortSignal.timeout(timeout),
    });
    const text = await r.text();
    return { ok: true, status: r.status, body: redact(text.slice(0, 200000)), durationMs: Date.now() - t0 };
  } catch (e) {
    return { ok: false, error: redact(e.message), durationMs: Date.now() - t0 };
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const path = url.pathname;

  // 健康检查不需要鉴权，便于探测端点是否存活
  if (path === '/health' && req.method === 'GET') {
    return send(res, 200, { ok: true, service: 'dsh-control-endpoint', uptimeSec: Math.floor((Date.now() - STARTED) / 1000) });
  }
  if (!authOk(req)) return send(res, 401, { ok: false, error: 'unauthorized: 需要 Bearer CONTROL_TOKEN' });

  try {
    if (path === '/info' && req.method === 'GET') {
      const nets = os.networkInterfaces();
      const ips = Object.values(nets).flat().filter((x) => x && x.family === 'IPv4' && !x.internal).map((x) => x.address);
      return send(res, 200, {
        ok: true, hostname: os.hostname(), platform: os.platform(), arch: os.arch(),
        ips, uptimeSec: Math.floor((Date.now() - STARTED) / 1000),
      });
    }
    if (path === '/exec' && req.method === 'POST') {
      const b = await readBody(req);
      if (!b.command) return send(res, 400, { ok: false, error: '缺少 command' });
      return send(res, 200, await runShell(b.command, b.timeoutMs));
    }
    if (path === '/http' && req.method === 'POST') {
      const b = await readBody(req);
      return send(res, 200, await runHttp(b));
    }
    return send(res, 404, { ok: false, error: 'unknown endpoint', endpoints: ['/health', '/info', '/exec', '/http'] });
  } catch (e) {
    return send(res, 400, { ok: false, error: redact(e.message) });
  }
});

if (!TOKEN) {
  console.error('[control] 拒绝启动：必须设置 CONTROL_TOKEN（勿写进公开仓库/代码/日志）');
  process.exit(1);
}
server.listen(PORT, HOST, () => {
  console.log(`[control] 秒级控制端点已启动 ${HOST}:${PORT}（Bearer 鉴权已开，脱敏值 ${REDACT.length} 项）`);
});
