#!/usr/bin/env node
/**
 * 三端共享任务队列（基于 GitHub 信箱，零依赖）
 * ------------------------------------------------------------
 * 本地 DSHM / Cloady 云端 DSH / GitHub Actions 云端，三方连同一个任务文件：
 *   - 投放方 push 任务（不要求在现场）
 *   - 三个执行端 claim 任务，谁先领谁干（乐观锁防重复认领）
 *   - 一端关机/下线，任务退回 pending，另一端自动接手（热备）
 *   - 结果写回，投放方 poll 取结果
 *
 * 任务状态：pending → running → done / failed(退回 pending)
 *
 * 环境变量：GITHUB_TOKEN, GH_REPO, GH_FILE(默认 hub/tasks.json)
 */
import { read, write, mutate } from './ghstore.mjs';

const EMPTY = { seq: 0, tasks: [] };

async function load() {
  const r = await read();
  if (r.ok && r.content && Array.isArray(r.content.tasks)) return r.content;
  return { ...EMPTY };
}

// push <kind> <json-payload> [to] [from] —— 返回一个新任务
function cmdPush(kind, payloadJson, to, from) {
  return async () => {
    let payload;
    try { payload = JSON.parse(payloadJson || '{}'); }
    catch { return { ok: false, error: 'payload 不是合法 JSON' }; }
    const res = await mutate((s) => {
      const t = {
        id: ++s.seq,
        kind,
        payload,
        to: to || 'any',          // 指定执行端身份，或 any 谁都能领
        from: from || 'anon',
        status: 'pending',
        createdAt: Date.now(),
        attempts: 0,
        claimedBy: null,
        claimedAt: null,
      };
      s.tasks.push(t);
      return s;
    }, 8, EMPTY);
    if (!res.ok) return { ok: false, error: res.error };
    const t = res.content.tasks[res.content.tasks.length - 1];
    return { ok: true, id: t.id, kind: t.kind, to: t.to };
  };
}

// claim <workerId> —— 原子认领一个 pending 任务（指定 to 的优先给对应端）
function cmdClaim(workerId) {
  return async () => {
    const res = await mutate((s) => {
      // 找一个还没被认领的：to 匹配该 worker 或 to=any
      const candidates = s.tasks.filter(
        (t) => t.status === 'pending' && (t.to === 'any' || t.to === workerId),
      );
      if (!candidates.length) return null;   // 没活，跳过写入
      // 优先给专门指名本端的，否则按创建时间先来先服务
      candidates.sort((a, b) => {
        const pa = a.to === workerId ? 0 : 1;
        const pb = b.to === workerId ? 0 : 1;
        return pa - pb || a.createdAt - b.createdAt || a.id - b.id;
      });
      const t = candidates[0];
      t.status = 'running';
      t.claimedBy = workerId;
      t.claimedAt = Date.now();
      t.attempts = (t.attempts || 0) + 1;
      return s;
    }, 8, EMPTY);
    if (!res.ok) return { ok: false, error: res.error };
    if (res.skipped) return { ok: true, task: null };
    // 找出刚被本端认领的那个（可能并发下认领到别的，按 claimedBy+claimedAt 定位）
    const mine = res.content.tasks
      .filter((t) => t.claimedBy === workerId && t.status === 'running')
      .sort((a, b) => b.claimedAt - a.claimedAt)[0];
    return { ok: true, task: mine || null };
  };
}

// done <id> <resultJson> —— 标记完成
function cmdDone(id, resultJson) {
  return async () => {
    let result;
    try { result = JSON.parse(resultJson || '{}'); }
    catch { result = { raw: resultJson }; }
    const res = await mutate((s) => {
      const t = s.tasks.find((x) => x.id === Number(id));
      if (!t) return null;
      t.status = 'done';
      t.result = result;
      t.doneAt = Date.now();
      return s;
    }, 8, EMPTY);
    return res.ok ? { ok: true, id: Number(id), status: 'done' } : { ok: false, error: res.error };
  };
}

// fail <id> <error> —— 退回 pending 让别端接手（尝试次数满了标记 failed 不再领）
function cmdFail(id, err) {
  return async () => {
    const res = await mutate((s) => {
      const t = s.tasks.find((x) => x.id === Number(id));
      if (!t) return null;
      if ((t.attempts || 0) >= 5) {
        t.status = 'failed';
      } else {
        t.status = 'pending';   // 退回，别的端/下次可再领
        t.claimedBy = null;
        t.claimedAt = null;
      }
      t.lastError = String(err || '').slice(0, 300);
      return s;
    }, 8, EMPTY);
    return res.ok ? { ok: true, id: Number(id) } : { ok: false, error: res.error };
  };
}

// list [status] —— 查看任务
function cmdList(status) {
  return async () => {
    const s = await load();
    const list = status ? s.tasks.filter((t) => t.status === status) : s.tasks;
    return { ok: true, total: s.tasks.length, tasks: list.slice(-30) };
  };
}

// watch <id> —— 查单个任务状态/结果
function cmdWatch(id) {
  return async () => {
    const s = await load();
    const t = s.tasks.find((x) => x.id === Number(id));
    return t ? { ok: true, task: t } : { ok: false, error: 'not found' };
  };
}

// clear —— 清空（测试/重置用）
async function cmdClear() {
  const res = await mutate(() => ({ ...EMPTY }));
  return res.ok ? { ok: true } : { ok: false, error: res.error };
}

const [cmd, ...args] = process.argv.slice(2);
let fn;
if (cmd === 'push') fn = cmdPush(args[0] || 'echo', args[1] || '{}', args[2], args[3]);
else if (cmd === 'claim') fn = cmdClaim(args[0] || 'anon');
else if (cmd === 'done') fn = cmdDone(args[0], args[1] || '{}');
else if (cmd === 'fail') fn = cmdFail(args[0], args[1]);
else if (cmd === 'list') fn = cmdList(args[0]);
else if (cmd === 'watch') fn = cmdWatch(args[0]);
else if (cmd === 'clear') fn = cmdClear;
else {
  console.log(`用法（先设 GITHUB_TOKEN / GH_REPO / GH_FILE）:
  node taskhub.mjs push <kind> '<json-payload>' [to] [from]
  node taskhub.mjs claim <workerId>
  node taskhub.mjs done <id> '<json-result>'
  node taskhub.mjs fail <id> <error>
  node taskhub.mjs list [status]
  node taskhub.mjs watch <id>
  node taskhub.mjs clear
kind: echo | shell | js | open | content | browser*`);
  process.exit(1);
}

fn().then((r) => console.log(JSON.stringify(r, null, 2)))
   .catch((e) => { console.error(JSON.stringify({ ok: false, error: String(e.message || e) })); process.exit(1); });
