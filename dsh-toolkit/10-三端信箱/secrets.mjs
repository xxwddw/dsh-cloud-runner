#!/usr/bin/env node
/**
 * 密钥金库读取器 —— 隐私隔离的核心
 * ============================================================
 * 设计原则（用户明确要求）：
 *   1. 业务隐私（API Key / token）只存【私有仓库】，公开仓库只出算力、零隐私落地。
 *   2. runner 运行时从私有仓库金库读密钥到【内存】，注入 env，用完即弃、不落盘。
 *   3. 任何日志、任务结果、错误信息输出前都经 redact() 脱敏，绝不回显密钥值。
 *   4. CLI 查询只列【键名】，永不回显值。
 *
 * 金库文件：私有仓库 xxwddw/ttt 的 hub/secrets.json
 *   格式：{ "DEEPSEEK_API_KEY": "sk-xxx", "自定义_KEY": "value", ... }
 *
 * 环境变量：
 *   GITHUB_TOKEN   能读私有金库的 PAT（存于公开仓库 Secret，日志自动打码）
 *   VAULT_REPO     金库仓库，默认 xxwddw/ttt
 *   VAULT_FILE     金库文件，默认 hub/secrets.json
 *   GH_DIRECT=1    Actions 环境直连 api.github.com
 */
import { read } from './ghstore.mjs';

const TOKEN = process.env.GITHUB_TOKEN || '';
const VAULT_REPO = process.env.VAULT_REPO || process.env.GH_REPO || 'xxwddw/ttt';
const VAULT_FILE = process.env.VAULT_FILE || 'hub/secrets.json';

// 从私有仓库金库读取全部密钥（只在内存，不落盘）
export async function loadSecrets() {
  const r = await read(VAULT_REPO, VAULT_FILE);
  if (!r.ok) {
    // 金库不存在时返回空，而不是报错退出——允许无密钥的任务照常运行
    if (r.status === 404) return { ok: true, secrets: {}, empty: true, repo: VAULT_REPO, file: VAULT_FILE };
    return { ok: false, error: r.error, status: r.status, secrets: {} };
  }
  const obj = (r.content && typeof r.content === 'object') ? r.content : {};
  // 过滤：只接受字符串值，键名规整为大写下划线
  const secrets = {};
  for (const [k, v] of Object.entries(obj)) {
    // 忽略下划线开头的说明性字段（如 _说明），只加载真正的密钥
    if (k.startsWith('_')) continue;
    // 单值密钥
    if (typeof v === 'string' && v.length > 0) { secrets[k] = v; continue; }
    // 轮换池：数组密钥（插件轮换调用用）—— 保留整个数组，runner 每次随机取一个
    if (Array.isArray(v)) {
      const arr = v.filter((x) => typeof x === 'string' && x.length > 0);
      if (arr.length) secrets[k] = arr;
    }
  }
  return { ok: true, secrets, repo: VAULT_REPO, file: VAULT_FILE };
}

// 把密钥注入 process.env（session 级，进程结束即消失）
export function injectToEnv(secrets) {
  const injected = [];
  for (const [k, v] of Object.entries(secrets)) {
    process.env[k] = v;
    injected.push(k);
  }
  return injected;
}

// 用完从内存清除
export function clearFromEnv(secrets) {
  for (const k of Object.keys(secrets)) delete process.env[k];
}

// 脱敏器：把任意文本中出现的密钥值替换成 ***
// 用于日志、任务结果、错误信息——确保密钥值永不外泄到公开仓库日志或回写结果
export function makeRedactor(secrets) {
  const vals = Object.values(secrets)
    .flatMap((v) => (Array.isArray(v) ? v : [v]))   // 轮换池数组里的每个值都要脱敏
    .filter((v) => typeof v === 'string' && v.length >= 4)
    .sort((a, b) => b.length - a.length); // 长值先替换，避免短值先命中
  return function redact(text) {
    let s = typeof text === 'string' ? text : (() => { try { return JSON.stringify(text); } catch { return String(text); } })();
    for (const v of vals) s = s.split(v).join('***REDACTED***');
    return s;
  };
}

// CLI：node secrets.mjs keys —— 只列键名，不回显值
import { fileURLToPath } from 'node:url';
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const cmd = process.argv[2] || 'keys';
  const r = await loadSecrets();
  if (cmd === 'keys') {
    console.log(JSON.stringify({
      ok: r.ok,
      repo: r.repo,
      file: r.file,
      empty: !!r.empty,
      keys: Object.keys(r.secrets || {}),  // 只列键名
      error: r.error,
    }, null, 2));
  } else if (cmd === 'check') {
    // 检查某个键是否存在（不回显值）
    const key = process.argv[3];
    console.log(JSON.stringify({ key, exists: !!(r.secrets && r.secrets[key]) }, null, 2));
  } else {
    console.log('用法: GITHUB_TOKEN=xxx node secrets.mjs <keys|check KEY>（永不回显密钥值）');
  }
}
