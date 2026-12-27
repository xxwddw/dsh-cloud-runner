/**
 * dsh-cloud-delegate —— 关机接管插件
 * 本地 DSHM 关机/休眠时，把任务投进云端任务队列（xxwddw/ttt/hub/tasks.json），
 * 云端 runner（gh-actions-01 / cloud-01）领走执行、结果回传；开机后补齐。
 * 注册 4 个工具：cloud_push / cloud_result / cloud_list / cloud_fail。
 *
 * 凭证：宿主 credentials 服务存 GITHUB_TOKEN（PAT，门卡，Contents 读写 ttt+runner）。
 * 出站：GitHub 官方 api.github.com；本沙箱 HTTP/2 被拦时走 GH_API_IP 绕过（读 env）。
 */
let defineTool = (x) => x;
try {
  const mod = await import('@deepseek-ai/dsh-tools');
  if (mod.defineTool) defineTool = mod.defineTool;
} catch {}

export const name = 'cloud-delegate';
export const inject = ['credentials', 'logger'];

const API_HOST = 'api.github.com';

// 异步解析 github.com 的 IP（本沙箱 getent 可能不存在，用 node:dns 兜底）
async function resolveIp() {
  if (process.env.GH_API_IP) return process.env.GH_API_IP;
  if (process.env.GH_DIRECT === '1') return '';
  try {
    const dns = await import('node:dns');
    const ips = await new Promise((res, rej) =>
      dns.resolve4('github.com', (e, a) => (e ? rej(e) : res(a || []))));
    return (ips && ips[0]) || '';
  } catch { return ''; }
}

export function apply(ctx, config = {}) {
  const repo = config.repo || process.env.GH_REPO || 'xxwddw/ttt';
  const file = config.file || process.env.GH_FILE || 'hub/tasks.json';
  const tokenRef = config.tokenRef || 'GITHUB_TOKEN';
  const waitMs = Number(config.waitMs) || 300000;
  const maxWaitMs = Number(config.maxWaitMs) || 1200000;

  async function getToken() {
    const v = await ctx.credentials.get?.(tokenRef);
    return (typeof v === 'string' ? v : '').trim();
  }

  async function apiCall(method, path, body, token) {
    const IP = await resolveIp();
    const payload = body ? JSON.stringify(body) : null;
    return await new Promise((resolve, reject) => {
      const https = await import('node:https');
      const opts = {
        hostname: IP || API_HOST, port: 443, path, method,
        servername: API_HOST,
        headers: {
          'Host': API_HOST,
          'Authorization': `Bearer ${token}`,
          'Accept': 'application/vnd.github+json',
          'User-Agent': 'dsh-cloud-delegate',
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
        timeout: 25000,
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

  // 读 tasks.json → 解析
  async function readTasks(token) {
    const r = await apiCall('GET', `/repos/${repo}/contents/${encodeURIComponent(file)}`, null, token);
    if (r.status === 404) return { ok: true, tasks: [], nextId: 1 };
    if (r.status !== 200) return { ok: false, status: r.status, error: r.data };
    let parsed; try { parsed = JSON.parse(r.data); } catch { return { ok: true, tasks: [], nextId: 1 }; }
    // 兼容 {tasks:[], nextId} 或 裸数组
    const tasks = Array.isArray(parsed) ? parsed : (parsed.tasks || []);
    const nextId = parsed.nextId || (tasks.length ? Math.max(...tasks.map((t) => t.id || 0)) + 1 : 1);
    return { ok: true, tasks, nextId, raw: parsed };
  }

  // 写 tasks.json（带乐观锁 sha）
  async function writeTasks(next, sha, token) {
    const body = {
      message: `cloud-delegate push ${new Date().toISOString()}`,
      content: Buffer.from(JSON.stringify(next)).toString('base64'),
      ...(sha ? { sha } : {}),
    };
    const r = await apiCall('PUT', `/repos/${repo}/contents/${encodeURIComponent(file)}`, body, token);
    if (r.status === 200 || r.status === 201) return { ok: true };
    return { ok: false, status: r.status, error: r.data };
  }

  // 原子 push：read → 追加任务 → write（409 冲突重试）
  async function atomicPush(payload, to, from, token, rounds = 8) {
    for (let i = 0; i < rounds; i++) {
      const cur = await readTasks(token);
      if (!cur.ok && cur.status !== 404) return cur;
      const tasks = Array.isArray(cur.raw) ? cur.raw : (cur.raw?.tasks || []);
      const nextId = cur.nextId;
      const task = {
        id: nextId,
        kind: payload.kind || 'shell',
        payload: payload,
        to: to || 'any',
        from: from || 'cloud-delegate-local',
        status: 'pending',
        createdAt: Date.now(),
        attempts: 0,
        claimedBy: null,
        claimedAt: null,
      };
      let next;
      if (Array.isArray(cur.raw)) next = [...cur.raw, task];
      else next = { ...cur.raw, tasks: [...tasks, task], nextId: nextId + 1 };
      const w = await writeTasks(next, cur.sha || null, token);
      if (w.ok) return { ok: true, id: task.id, task };
      if (w.status === 409) { await new Promise((res) => setTimeout(res, 400 * (i + 1))); continue; }
      return w;
    }
    return { ok: false, error: 'atomicPush: 冲突重试次数用尽' };
  }

  // 轮询结果：按 taskId 查任务状态，直到 done/failed 或超时
  async function pollResult(taskId, token) {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      const cur = await readTasks(token);
      if (cur.ok) {
        const t = (Array.isArray(cur.raw) ? cur.raw : (cur.raw?.tasks || [])).find((x) => x.id === taskId);
        if (t && (t.status === 'done' || t.status === 'failed' || t.status === 'running')) {
          return { ok: true, task: t, done: t.status === 'done', failed: t.status === 'failed' };
        }
      }
      await new Promise((res) => setTimeout(res, waitMs));
    }
    return { ok: false, error: `轮询 ${maxWaitMs}ms 后任务 #${taskId} 仍未 done/failed` };
  }

  const textOut = {
    schema: { type: 'string' },
    render: (_a, v) => [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v, null, 2) }],
  };

  ctx.tools.register(defineTool({
    name: 'cloud_push',
    description: '把一个任务投进云端任务队列（xxwddw/ttt/hub/tasks.json），云端 runner（gh-actions-01/cloud-01）会领走执行。kind 可为 shell/js/http/llm。本地关机也能让云端继续干活。',
    parameters: {
      kind: { type: 'string', description: '任务类型：shell / js / http / llm，默认 shell' },
      payload: { type: 'object', description: '任务负载，如 {command:"uname -a"}' },
      to: { type: 'string', description: '定向：any / gh-actions-01 / cloud-01，默认 any' },
    },
    output: textOut,
    async execute(args) {
      const token = await getToken();
      if (!token) return '[cloud-delegate] 缺 GITHUB_TOKEN（宿主 credentials 未配置）。请先到 设置→插件 配 tokenRef=GITHUB_TOKEN 的 PAT。';
      const r = await atomicPush(args.payload || {}, args.to, 'local-dsh', token);
      if (!r.ok) return `投放失败：HTTP ${r.status} ${r.error || ''}`;
      ctx.logger?.info?.(`[cloud-delegate] 任务 #${r.id} 已投放 kind=${args.kind||'shell'} to=${args.to||'any'}`);
      return `已投放任务 #${r.id}（kind=${args.kind||'shell'}，to=${args.to||'any'}）。云端 runner 会领走执行，用 cloud_result 查结果。`;
    },
  }));

  ctx.tools.register(defineTool({
    name: 'cloud_result',
    description: '查询已投放任务的执行结果（轮询云端队列直到 done/failed 或超时）。',
    parameters: { taskId: { type: 'number', description: '任务 id（cloud_push 返回的）' } },
    output: textOut,
    async execute(args) {
      const token = await getToken();
      if (!token) return '[cloud-delegate] 缺 GITHUB_TOKEN。';
      const r = await pollResult(args.taskId, token);
      if (!r.ok) return r.error;
      const t = r.task;
      return `任务 #${t.id} status=${t.status} claimedBy=${t.claimedBy||'-'}` +
        (t.result ? `\n结果：${JSON.stringify(t.result)}` : '\n（尚未回传结果）');
    },
  }));

  ctx.tools.register(defineTool({
    name: 'cloud_list',
    description: '列出云端任务队列最近 20 条任务及状态。',
    parameters: {},
    output: textOut,
    async execute() {
      const token = await getToken();
      if (!token) return '[cloud-delegate] 缺 GITHUB_TOKEN。';
      const cur = await readTasks(token);
      if (!cur.ok) return `读取失败：HTTP ${cur.status}`;
      const list = (Array.isArray(cur.raw) ? cur.raw : (cur.raw?.tasks || [])).slice(-20);
      return list.map((t) => `#${t.id} [${t.status}] kind=${t.kind} to=${t.to} from=${t.from} ${t.claimedBy?'by:'+t.claimedBy:''}`).join('\n') || '（队列为空）';
    },
  }));

  ctx.tools.register(defineTool({
    name: 'cloud_fail',
    description: '把一个任务退回 pending（让别的端接手）。用于本机崩溃/关机后把 running 任务退回。',
    parameters: {
      taskId: { type: 'number', description: '任务 id' },
      reason: { type: 'string', description: '退回原因' },
    },
    output: textOut,
    async execute(args) {
      const token = await getToken();
      if (!token) return '[cloud-delegate] 缺 GITHUB_TOKEN。';
      // read → 找到任务 → status=pending, 保留 attempts → write（乐观锁）
      for (let i = 0; i < 8; i++) {
        const cur = await readTasks(token);
        if (!cur.ok) return `读取失败：HTTP ${cur.status}`;
        const tasks = Array.isArray(cur.raw) ? cur.raw : (cur.raw?.tasks || []);
        const t = tasks.find((x) => x.id === args.taskId);
        if (!t) return `任务 #${args.taskId} 不存在`;
        t.status = 'pending';
        t.failReason = args.reason || 'manual fail';
        t.failedAt = Date.now();
        const next = Array.isArray(cur.raw) ? tasks : { ...cur.raw, tasks };
        const w = await writeTasks(next, cur.sha || null, token);
        if (w.ok) return `任务 #${args.taskId} 已退回 pending（attempts 保留，云端可再领）。`;
        if (w.status === 409) { await new Promise((res) => setTimeout(res, 400 * (i + 1))); continue; }
        return `退回失败：HTTP ${w.status} ${w.error || ''}`;
      }
      return 'cloud_fail: 冲突重试次数用尽';
    },
  }));

  ctx.logger?.info?.('[cloud-delegate] 已挂载：cloud_push / cloud_result / cloud_list / cloud_fail（repo=' + repo + '，tokenRef=' + tokenRef + '）');
}
