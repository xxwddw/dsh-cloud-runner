/**
 * dsh-browser-bridge —— 给 DSH 注册一组"远程浏览器"工具
 * ------------------------------------------------------------
 * 装上后，DSH（无论云端还是 DSHM）就拥有这些能力：
 *   browser_open       打开网页（真浏览器，可过人机验证）
 *   browser_js         在页面执行任意 JS（点击/填表/取数据全靠它）
 *   browser_content    取当前页面渲染后的文字
 *   browser_click      按 CSS 选择器点击元素
 *   browser_type       按 CSS 选择器填写输入框
 *   browser_tabs       列出所有标签页
 *   browser_cookies    查看当前站点的 cookie 名称
 *
 * 所有能力都是通过 HTTP 调用"远程浏览器服务"，
 * 所以 DSH 本身不需要浏览器、不需要渲染、不需要过验证。
 */

// defineTool 只是把工具定义原样返回的小工具；若当前 DSH 没这个包，用恒等函数兜底。
let defineTool = (x) => x;
try {
  const mod = await import('@deepseek-ai/dsh-tools');
  if (mod.defineTool) defineTool = mod.defineTool;
} catch { /* 用恒等函数兜底，兼容没有该包的 DSHM */ }

export const name = 'browser-bridge';

const textOutput = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
};

function tool(name, description, parameters, run) {
  return defineTool({
    name,
    description,
    parameters,
    output: textOutput,
    async execute(args) {
      return await run(args);
    },
  });
}

export function apply(ctx, config = {}) {
  const endpoint = (config.endpoint || 'http://127.0.0.1:8787').replace(/\/$/, '');
  const token = config.token || '';

  async function call(path, body = {}) {
    const res = await fetch(`${endpoint}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    if (!res.ok) throw new Error(typeof data === 'object' ? (data.error || JSON.stringify(data)) : String(data));
    return data;
  }

  ctx.tools.register(tool(
    'browser_open',
    '用云端真浏览器打开一个网址（能过 Cloudflare 等人机验证，共享已登录账号）。返回标签页 id、最终网址和标题。',
    { url: { type: 'string', required: true, description: '要打开的完整网址 http(s)://...' },
      waitMs: { type: 'number', description: '打开后等待渲染的毫秒数，默认 1500' } },
    (args) => call('/navigate', { url: args.url, waitMs: args.waitMs ?? 1500 }),
  ));

  ctx.tools.register(tool(
    'browser_js',
    '在当前网页执行一段 JavaScript 并返回结果。可用来点击、填表、滚动、提取任意数据。例：document.title',
    { expression: { type: 'string', required: true, description: '要执行的 JS 表达式' },
      targetId: { type: 'string', description: '指定标签页 id，省略则用第一个' } },
    async (args) => (await call('/js', { expression: args.expression, targetId: args.targetId })).result,
  ));

  ctx.tools.register(tool(
    'browser_content',
    '读取当前网页渲染后的文字内容（含标题、网址），用于理解页面、验证操作结果。',
    { targetId: { type: 'string', description: '指定标签页 id，省略则用第一个' } },
    (args) => call('/content', { targetId: args.targetId }),
  ));

  ctx.tools.register(tool(
    'browser_click',
    '按 CSS 选择器点击网页上的一个元素，例如 button.submit 或 #login。',
    { selector: { type: 'string', required: true, description: 'CSS 选择器' } },
    async (args) => {
      const expr = `(()=>{const e=document.querySelector(${JSON.stringify(args.selector)});if(!e)return 'NOT_FOUND';e.click();return 'CLICKED';})()`;
      return (await call('/js', { expression: expr })).result;
    },
  ));

  ctx.tools.register(tool(
    'browser_type',
    '按 CSS 选择器向输入框填入文字，例如 input[name=email]。',
    { selector: { type: 'string', required: true, description: 'CSS 选择器' },
      text: { type: 'string', required: true, description: '要填入的文字' } },
    async (args) => {
      const expr = `(()=>{const e=document.querySelector(${JSON.stringify(args.selector)});if(!e)return 'NOT_FOUND';const s=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;s.call(e,${JSON.stringify(args.text)});e.dispatchEvent(new Event('input',{bubbles:true}));return 'TYPED';})()`;
      return (await call('/js', { expression: expr })).result;
    },
  ));

  ctx.tools.register(tool(
    'browser_tabs',
    '列出当前浏览器打开的所有标签页（id、网址、标题）。',
    {},
    () => call('/tabs', {}),
  ));

  ctx.tools.register(tool(
    'browser_cookies',
    '查看当前站点已保存的 cookie 名称，确认登录态是否还在。',
    {},
    () => call('/cookies', {}),
  ));

  ctx.logger?.info?.('[browser-bridge] tools registered, endpoint =', endpoint);
}
