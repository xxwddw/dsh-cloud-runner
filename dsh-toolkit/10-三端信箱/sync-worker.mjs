#!/usr/bin/env node
/**
 * GitHub 信箱 —— 常驻自动同步器（零依赖）
 * ------------------------------------------------------------
 * 两端（本地 DSHM / 云端 DSH）开机后各跑一个，身份靠 CONSUMER_ID 区分。
 * 它做三件事，全自动、不用手动敲：
 *   1. 定时轮询 GitHub 信箱（poll）
 *   2. 把发给自己的新消息按发送时间顺序落到本地收件箱文件
 *   3. ACK 推进位点，保证不重复收
 *
 * 环境变量：
 *   GITHUB_TOKEN  必需，需 Contents: read and write
 *   GH_REPO       owner/repo        默认 xxwddw/ttt
 *   GH_FILE       仓库内文件        默认 hub/messages.json
 *   CONSUMER_ID   本端身份          默认 anon（本地设 harmony-01，云端设 cloud-01）
 *   INBOX_FILE    本地收件箱路径    默认 ./inbox/<CONSUMER_ID>.jsonl
 *   POLL_MS       轮询间隔毫秒      默认 15000
 *   ON_MESSAGE    收到消息时执行的 shell 命令（可选），消息 JSON 通过 stdin 传入
 */
import { read, write } from './ghstore.mjs';
import { appendFileSync, mkdirSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { execSync } from 'node:child_process';

const TOKEN = process.env.GITHUB_TOKEN || '';
const REPO = process.env.GH_REPO || 'xxwddw/ttt';
const FILE = process.env.GH_FILE || 'hub/messages.json';
process.env.GITHUB_TOKEN = TOKEN;
process.env.GH_REPO = REPO;
process.env.GH_FILE = FILE;

const CONSUMER_ID = process.env.CONSUMER_ID || 'anon';
const INBOX_FILE = resolve(process.env.INBOX_FILE || `./inbox/${CONSUMER_ID}.jsonl`);
const POLL_MS = Number(process.env.POLL_MS || 15000);
const ON_MESSAGE = process.env.ON_MESSAGE || '';

function log(...a) { console.log(`[${new Date().toISOString()}]`, ...a); }

async function load() {
  const r = await read();
  if (r.ok && r.content && Array.isArray(r.content.messages)) return r.content;
  return { seq: 0, messages: [], offsets: {} };
}

async function tick() {
  try {
    const s = await load();
    const offset = s.offsets[CONSUMER_ID] || 0;
    const list = s.messages
      .filter((m) => m.seq > offset && (m.to === CONSUMER_ID || m.to === 'all'))
      .sort((a, b) => a.createdAt - b.createdAt || a.seq - b.seq);
    if (!list.length) return;

    mkdirSync(dirname(INBOX_FILE), { recursive: true });
    for (const m of list) {
      appendFileSync(INBOX_FILE, JSON.stringify(m) + '\n');
      log(`收到 seq=${m.seq} [${m.from}→${m.to}] ${m.payload?.text ?? ''} (createdAt=${m.createdAt})`);
      if (ON_MESSAGE) {
        try {
          execSync(ON_MESSAGE, {
            input: JSON.stringify(m),
            encoding: 'utf8',
            stdio: ['pipe', 'inherit', 'inherit'],
            timeout: 30000,
          });
        } catch (e) { log('ON_MESSAGE 执行失败:', String(e.message || e).slice(0, 120)); }
      }
    }
    // ACK 到本批最大 seq
    const maxSeq = Math.max(...list.map((m) => m.seq));
    s.offsets[CONSUMER_ID] = Math.max(offset, maxSeq);
    const r = await write(s);
    if (r.ok) log(`ACK 位点推进到 ${s.offsets[CONSUMER_ID]}`);
    else log('ACK 写入失败:', r.error);
  } catch (e) {
    log('轮询出错（下次重试）:', String(e.message || e).slice(0, 120));
  }
}

log(`启动同步器 consumer=${CONSUMER_ID} repo=${REPO} file=${FILE} inbox=${INBOX_FILE} poll=${POLL_MS}ms`);
await tick();
setInterval(tick, POLL_MS);
