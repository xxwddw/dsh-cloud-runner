#!/usr/bin/env node
/**
 * 离线消息自动同步器（两端常驻）
 * ------------------------------------------------------------
 * 开机后自动运行：
 *   1. 连上桥接中心，按 consumerId 拉取所有 seq > 上次位点的消息
 *   2. 服务端已按「发送时间 createdAt」升序排好，逐条落到本地收件箱
 *   3. ACK 位点，下次开机/轮询不再重复
 *
 * 环境变量：
 *   BRIDGE_URL   桥接中心公网地址
 *   BRIDGE_TOKEN 鉴权密钥
 *   CONSUMER_ID  本端身份（如 cloud-01 / harmony-01），默认取 WORKER_ID
 *   INBOX_FILE   本地收件箱路径（JSONL 追加），默认 ./inbox/<id>.jsonl
 *   POLL_MS      轮询间隔，默认 5000
 *   ON_MESSAGE   可选：收到消息后执行的命令，消息 JSON 通过环境变量 MSG 传入
 *
 * 用法：CONSUMER_ID=harmony-01 BRIDGE_URL=https://xxx node sync-worker.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE = (process.env.BRIDGE_URL || 'http://127.0.0.1:8787').replace(/\/$/, '');
const TOKEN = process.env.BRIDGE_TOKEN || '';
const CONSUMER_ID = process.env.CONSUMER_ID || process.env.WORKER_ID || `consumer-${process.pid}`;
const INBOX_FILE = process.env.INBOX_FILE || path.join(__dirname, 'inbox', `${CONSUMER_ID}.jsonl`);
const POLL_MS = Number(process.env.POLL_MS || 5000);
const ON_MESSAGE = process.env.ON_MESSAGE || '';

async function call(pathname, body = {}, method = 'POST') {
  let url = BASE + pathname;
  const headers = {};
  if (TOKEN) headers.Authorization = `Bearer ${TOKEN}`;
  if (method === 'GET') {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(body)) if (v !== undefined && v !== null) q.set(k, String(v));
    if (q.toString()) url += '?' + q;
  } else {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(url, {
    method, headers,
    body: method === 'POST' ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || JSON.stringify(data));
  return data;
}

function deliver(msg) {
  fs.mkdirSync(path.dirname(INBOX_FILE), { recursive: true });
  fs.appendFileSync(INBOX_FILE, JSON.stringify(msg) + '\n');
  const when = new Date(msg.createdAt).toLocaleString('zh-CN', { hour12: false });
  console.log(`[${CONSUMER_ID}] ${when} 收到 ${msg.from} 的消息: ${JSON.stringify(msg.payload)}`);
  if (ON_MESSAGE) {
    try {
      execSync(ON_MESSAGE, {
        env: { ...process.env, MSG: JSON.stringify(msg) },
        stdio: 'inherit', timeout: 60000,
      });
    } catch (e) {
      console.error(`[${CONSUMER_ID}] ON_MESSAGE 执行失败: ${e.message}`);
    }
  }
}

let running = true;
process.on('SIGTERM', () => { running = false; });
process.on('SIGINT', () => { running = false; });

async function loop() {
  console.log(`[${CONSUMER_ID}] 自动同步器启动，入口 ${BASE}，间隔 ${POLL_MS}ms，收件箱 ${INBOX_FILE}`);
  while (running) {
    try {
      const r = await call('/msg/sync', { consumerId: CONSUMER_ID }, 'GET');
      for (const m of r.messages) deliver(m);
      if (r.messages.length) {
        const last = Math.max(...r.messages.map((m) => m.seq));
        await call('/msg/ack', { consumerId: CONSUMER_ID, seq: last });
        console.log(`[${CONSUMER_ID}] 已确认到第 ${last} 条`);
      }
    } catch (e) {
      console.error(`[${CONSUMER_ID}] 同步失败，稍后重试: ${e.message}`);
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

loop();
