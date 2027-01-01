/**
 * Cloudflare Worker —— 永不间断的「心跳 + 兜底触发器」
 * ============================================================
 * 为什么需要它（2027-01-01 的教训）：
 *   GitHub Actions 的 on:schedule 是 best-effort、无 SLA 的调度，
 *   高峰期会延迟甚至整条丢弃（被丢弃时连 run 记录都不产生）。
 *   实测 schedule 事件实际间隔 9~13 小时，不能当长久沙箱。
 *
 *   所以需要「一个真的不会停的东西」来当心跳源。
 *   Cloudflare Workers 免费版具备：
 *     - 只需邮箱注册，不需要信用卡
 *     - Cron Triggers 免费（每账户 5 个），间隔可到 1 分钟
 *     - 免费额度 100,000 请求/天
 *     - 全球边缘节点，不存在「机器休眠」
 *   它的 CPU 时间限制只统计本地计算，网络等待不计时，
 *   所以「发几个 HTTP 请求」这种活完全够用。
 *
 * 它做什么（不是干活，是「保命」）：
 *   1. 定时（默认每 5 分钟）检查 GitHub 上 cloud-02 的执行端是否还活着；
 *   2. 如果没有活的 run → 调 repository_dispatch / workflow_dispatch 把链条拉起来；
 *   3. 顺带探一下 cloud-01 的健康端点；
 *   4. 它自己也是一个 HTTP 端点，可被本地/云端「秒级指挥」。
 *
 * 部署步骤：
 *   1. https://dash.cloudflare.com/sign-up 只用邮箱注册（不要选任何付费档）
 *   2. Workers & Pages → Create → 粘贴本文件 → Deploy
 *   3. 拿到 *.workers.dev 地址
 *   4. 设置变量（Settings → Variables and Secrets）：
 *        GH_TOKEN      = 有 Actions: write 的 PAT
 *        GH_REPO       = xxwddw/dsh-cloud-runner
 *        WORKFLOW      = dsh-cloud-worker.yml
 *        CLOUD01_HEALTH= https://<cloud-01 公网地址>/health
 *        API_TOKEN     = 可选，设了则 HTTP 入口要 Bearer 校验
 *   5. 加 Cron Trigger（每 5 分钟）：Workers → Triggers → Cron Triggers → Add
 *
 * 说明：这是「兜底补链器」，不是主执行体。
 *   主执行体仍然是 GitHub Actions（它才有真 CPU/内存/完整 shell）。
 *   本 Worker 的价值是：当 Actions 的接力链断了，它能在几分钟内发现并补上，
 *   这才是「一直不断」的真实含义 —— 不依赖单一平台的调度器永不失败，
 *   而是靠两个互相独立的调度源 + 对方兜底。
 */

// 默认配置（可被 env 覆盖）
const DEFAULTS = {
  GH_REPO: 'xxwddw/dsh-cloud-runner',
  WORKFLOW: 'dsh-cloud-worker.yml',
  CLOUD01_HEALTH: '',
};
const API = 'https://api.github.com';

// 判定「cloud-02 已断链」的时间阈值：
// Actions 单 job 上限 6h，接力提前 8 分钟 dispatch → 正常相邻 run 间隔 < 70 分钟。
// 超过 75 分钟还没新 run，就认为链条断了，拉一个新的。
const STALE_MIN_MS = 75 * 60 * 1000;

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

/** 合并 env 与默认值 */
function config(env) {
  return {
    GH_TOKEN: (env && env.GH_TOKEN) || '',
    GH_REPO: (env && env.GH_REPO) || DEFAULTS.GH_REPO,
    WORKFLOW: (env && env.WORKFLOW) || DEFAULTS.WORKFLOW,
    CLOUD01_HEALTH: (env && env.CLOUD01_HEALTH) || DEFAULTS.CLOUD01_HEALTH,
    API_TOKEN: (env && env.API_TOKEN) || '',
  };
}

/** 调 GitHub API（Workers 里网络等待不计入 CPU 时间） */
async function gh(cfg, method, path, body) {
  if (!cfg.GH_TOKEN) return { status: 0, data: 'GH_TOKEN not configured' };
  const r = await fetch(API + path, {
    method,
    headers: {
      Authorization: 'Bearer ' + cfg.GH_TOKEN,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'dsh-heartbeat-worker',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data };
}

/** 列出最近若干个 run */
async function recentRuns(cfg, n = 5) {
  const r = await gh(cfg, 'GET',
    `/repos/${cfg.GH_REPO}/actions/workflows/${encodeURIComponent(cfg.WORKFLOW)}/runs?per_page=${n}`);
  if (r.status !== 200) return { ok: false, error: r.data };
  return {
    ok: true,
    runs: (r.data.workflow_runs || []).map((x) => ({
      id: x.id, status: x.status, conclusion: x.conclusion,
      event: x.event, createdAt: x.created_at,
    })),
  };
}

/** 触发一次执行端 */
async function trigger(cfg, reason) {
  // 首选 repository_dispatch（走 webhook 事件路径，优先级高于 schedule 队列）
  const p1 = await gh(cfg, 'POST', `/repos/${cfg.GH_REPO}/dispatches`, { event_type: 'dsh-relay' });
  if (p1.status === 204) return { ok: true, via: 'repository_dispatch' };
  // 回退 workflow_dispatch
  const p2 = await gh(cfg, 'POST',
    `/repos/${cfg.GH_REPO}/actions/workflows/${encodeURIComponent(cfg.WORKFLOW)}/dispatches`,
    { ref: 'main', inputs: { relay: reason } });
  if (p2.status === 204) return { ok: true, via: 'workflow_dispatch' };
  return { ok: false, via: null, status: p2.status, detail: p2.data };
}

/** 核心心跳：判断链路是否还活着，断了就补 */
async function heartbeat(cfg) {
  const at = new Date().toISOString();
  if (!cfg.GH_TOKEN) return { ok: false, at, error: 'GH_TOKEN not configured' };

  const rr = await recentRuns(cfg, 5);
  if (!rr.ok) return { ok: false, at, error: rr.error };

  const alive = rr.runs.find((x) => x.status === 'in_progress' || x.status === 'queued');
  if (alive) return { ok: true, at, action: 'alive', run: alive };

  const last = rr.runs[0];
  const ageMs = last ? Date.now() - new Date(last.createdAt).getTime() : Infinity;
  if (ageMs < STALE_MIN_MS) {
    return { ok: true, at, action: 'wait', lastRun: last, ageMin: Math.round(ageMs / 60000) };
  }

  const t = await trigger(cfg, 'heartbeat');
  return {
    ok: t.ok, at, action: t.ok ? 'dispatched' : 'failed',
    ageMin: Math.round(ageMs / 60000), via: t.via, detail: t.detail || null,
  };
}

/** 顺手探一下 cloud-01 是否健康 */
async function checkCloud01(cfg) {
  if (!cfg.CLOUD01_HEALTH) return { skipped: true };
  try {
    const r = await fetch(cfg.CLOUD01_HEALTH, { signal: AbortSignal.timeout(8000) });
    return { status: r.status, alive: r.status < 500 };
  } catch (e) {
    return { alive: false, error: String(e.message || e).slice(0, 160) };
  }
}

// ---------- 入口 ----------
export default {
  // Cron Trigger 入口：每 5 分钟跑一次
  async scheduled(event, env) {
    const cfg = config(env);
    const hb = await heartbeat(cfg);
    const c01 = await checkCloud01(cfg);
    console.log(JSON.stringify({ ...hb, cloud01: c01 }));
  },

  // HTTP 入口：本地/云端可秒级调用，用来「立刻检查并补链」
  async fetch(request, env) {
    const url = new URL(request.url);
    const cfg = config(env);

    // 可选鉴权：设了 API_TOKEN 就要求 Bearer 一致
    if (cfg.API_TOKEN) {
      const got = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
      if (got !== cfg.API_TOKEN) return json({ ok: false, error: 'unauthorized' }, 401);
    }

    switch (url.pathname) {
      case '/health':
        return json({ ok: true, service: 'dsh-heartbeat', at: new Date().toISOString() });
      case '/runs':
        return json(await recentRuns(cfg, 10));
      case '/trigger':
        return json(await trigger(cfg, url.searchParams.get('reason') || 'manual'));
      case '/heartbeat':
      case '/':
      default: {
        const hb = await heartbeat(cfg);
        const c01 = await checkCloud01(cfg);
        return json({ ...hb, cloud01: c01 });
      }
    }
  },
};
