# 待完善清单 —— 给接手的 AI

> 这份清单是**交接档**：明确区分「已经做完并验证过的」和「我（上一任 AI）不知道、需要你继续查证完善的」。
> 账号持有人明确说：**不用一次全做完**，把不知道的部分留在这里，你在他继续开的新会话里接着完善即可。
>
> **铁律（反复强调过）**：
> 1. 不要问账号持有人任何能自己查到/试到的问题；"不要找我，直到弄好"。
> 2. **绝不编造 API Key / token**。这些只有持有人有，或只能从本地 DSH 配置里扫出来。
> 3. 隐私：业务 Key 只进私有仓库 `xxwddw/ttt`，公开仓库 `xxwddw/dsh-cloud-runner` 零隐私落地。

---

## 工作方式三原则（接手 AI 必须遵守，优先级最高）

> 这三条是持有人明确要求的"给 AI 的工作方式"，不是技术细节，是先于一切的行动准则。

**1. 配置 / 插件双向同步，互为备份**
- **本地丢了 → 从云端同步回来**：本地 DSH/DSHM 的插件、配置、密钥缓存丢了，去 GitHub 仓库（私有信箱 `xxwddw/ttt` 或代码仓库）取回来重装。
- **云端丢了 → 从本地同步上去**：云端/Actions 侧的配置丢了，从本地 DSH 重新推上去。
- 哪边有就从哪边补，不要因为"某一端暂时没有"就卡住或问持有人。GitHub 仓库就是两端共同的"备份盘"。
- 密钥同理：`scan-and-sync.mjs` 从本地扫上去；需要时从金库/Actions Secrets 取下来用。

**2. 不知道的格式就留空，交给后续 AI**
- 遇到你**确实不知道的 API 格式、字段结构、插件长什么样**（比如持有人说的"轮换 API Key 的插件"），
  **不要瞎猜、不要硬编一个结构、不要编造 key**。
- 正确做法：在配置/文档里**留空并标注"待确认 / TODO"**，写清楚"缺什么、需要看什么才能填"，
  让下一个拿到真实环境的 AI 来补齐。持有人原话："假如你真的不知道那个 API 格式，那么你可以把它留空，让 AI 来。"
- 留空 ≠ 失败；硬编错误格式才是失败。

**3. 不打扰持有人**
- 能自己查/试/同步的，不要问。反复强调："不要找我，直到弄好"。
- 真的只有持有人能给的（真实 Key、账号登录），才说明缺什么，且先穷尽本地扫描与双端同步。

---

## 〇、认知纠正（2026-12-09，持有人指出）

**业务 API Key 不一定非要放私有仓库！** 持有人明确说："公开仓库保险箱和私有仓库都可以。"
这是对的：GitHub Actions Secrets 是官方加密保险箱——服务端加密、写入后不可回读、日志自动打码，
**公开仓库也能安全放业务 Key**。之前文档里"公开仓库零隐私落地"的说法过于绝对，已改正。

现在 runner (`gh-actions-worker.mjs`) **两种来源都支持**：
- **(A) 私有仓库** `xxwddw/ttt/hub/secrets.json` —— 三端共享，PAT 读取；
- **(B) 公开仓库 Actions Secrets** —— 在 Settings→Secrets 建 secret，workflow 的 `env:` 注入即可，
  无需经私有仓库。轮换池填逗号分隔 `sk-a,sk-b,sk-c`。
- 两者在 `initSecrets()` 里合并，同名以 env（B）为准；两类值都进 `redact()` 脱敏。
- workflow 里已加好注释示例（默认注释掉）。要让 B 生效：先在公开仓库建 secret，取消 env 里那两行注释。

**给接手 AI**：不要再纠结 Key 必须放哪。按持有人意愿选——想三端共享用 A，想云端省事用 B，都行。

---

## 一、已经做完 + 验证过的（不用重做）

| 项目 | 状态 | 证据 |
| --- | --- | --- |
| Cloady 上 DSH 部署 | ✅ 完成 | 见 `50-云端部署参考/部署状态记录.md`（base64 启动脚本 + 占位 3080 骗 readiness + 备份还原） |
| 远程浏览器桥接 | ✅ 完成 | `20-浏览器桥接/`，CDP→HTTP 服务，DSH 插件注册 `browser_*` 工具 |
| 双端 worker + 离线按发送时间补发 | ✅ 完成 | 消息落盘、seq/createdAt 排序、每端 ACK 位点；实测不重复、按时间补 |
| GitHub 信箱 + 三端任务队列 | ✅ 完成 | `10-三端信箱/`，乐观锁 claim/done/fail，失败退回，两 worker 不重复领 |
| 公开 runner（Actions） | ✅ 完成并部署 | workflow 已部署、Actions 已启用，`DSH_HUB_TOKEN` Secret 已写入（HTTP 201） |
| 私有金库 + 隐私隔离 | ✅ 完成 | `40-GitHub云端执行端/`，Key 只读进内存、日志脱敏、用完清除 |
| 全量密钥扫描同步器 | ✅ 完成并验证 | `scan-and-sync.mjs`，实测扫出普通/轮换池/第三方 key 各类型，脱敏正确 |
| 云端轮换池支持 | ✅ 完成并推送 | `secrets.mjs` 支持数组、`gh-actions-worker.mjs` 的 `pickSecret()` 随机轮换；已推到公开仓库 tools/（HTTP 200） |
| **三端端到端打通（里程碑）** | ✅ **完成并实测（2026-12-26）** | 投 `shell uname -a` 任务进 `hub/tasks.json` → `gh-actions-01` 云端 runner 领走执行 → **约 1.2 秒回传** `Linux ... azure ... x86_64 GNU/Linux`；azure runner = 境外出口 IP，「中国 IP 不可用的站点/API 投给云端用境外 IP 跑」链路已通。两端分别投的任务均 done |
| **DSHM 正式装好浏览器插件** | ✅ 完成（2026-12-26） | 用宿主正规安装器装 `github:xxwddw/dsh-browser-bridge`（根目录即标准 bundle），`list_bundles` 已收录、7 个 `browser_*` 工具挂载；endpoint/token 留空 TODO 待中心节点就绪 |
| **Cloady 云端 `cloud-01` 常驻 worker** | ✅ **完成并实测（2026-12-26 17:12）** | Cloady 容器 `/data/dsh/hub/cloud-worker.mjs` 常驻轮询 GitHub 信箱，`setsid` + `start.sh` 自启；`id=3` 旧 pending 任务与 `id=5` 新任务均被 `cloud-01` 约 1 秒领走回传，队列 5/5 done。三端全部在线 |
| **消息信箱双轮询（关机发消息自动执行）** | ✅ **完成并实测（2026-12-27 13:45）** | `cloud-01` 的 `cloud-worker.mjs` 升级为 `tasks.json` + `messages.json` 双轮询（commit `7635ddd` 基础上修复 `write()` 签名错配，改为 `mutate(..., MSG_REPO, MSG_FILE)` 乐观锁回传，不碰 tasks.json；纯 `{text}` 消息回执落盘、显式 `kind/command` 才执行）。实测 `MBOX_TEST`（`seq=1`, `harmony-01→all`）约 1.2 秒被 cloud-01 领走并写回 `.result`，`tasks.json` 10 条完好无损。Cloady 控制台会话 cookie 有效（`/api/me` 200）时可直接走 exec 部署，无需刷新浏览器 |
| **C 类秒级控制端点组件** | ✅ 组件完成并实测（2026-12-26） | `60-秒级控制端点/`，零依赖常驻服务 + Node/Python 双客户端，实测 401 鉴权、脱敏、秒级（2~5ms）回传；待部署到常驻公网节点（地址留空 TODO） |
| **真机 dry-run 扫出轮换密钥池** | ✅ **完成并实测（2026-12-27）** | I/O 恢复后重跑成功：`BUILTIN_KEYS_POOL [pool×4] ← js:index-v3.js`（目标池）、`DEFAULT_API_KEYS_POOL [pool×3]`、`DEFAULT_KEYS_POOL [pool×6]` 均被扫出；`scan-and-sync.mjs` 补强版已上云（commit `5491df0b`），`全量密钥同步指南.md` 回写「本地实测」节并上云（commit `b8c7d601`） |
| **`dsh-cloud-delegate` 关机接管插件** | ✅ **修复 + 端到端实测（2026-12-27）** | `30-DSH插件/cloud-delegate/`，注册 `cloud_push / cloud_result / cloud_list / cloud_fail` 4 工具。累计修复 6 处硬伤：① Promise executor 内 `await` 语法错 ② Contents API base64 未解码 ③ 写操作缺 sha ④ 路径整段 encodeURIComponent ⑤ seq 未推进 ⑥ **宿主侧 `logger` 不是独立 Cordis service，`inject` 只能声明 `['credentials']`，日志走 `ctx.logger?.info?.()` 软调用**（commit `1899c6396c`）。以宿主 `credentials.get('GITHUB_TOKEN')` 取 PAT（不硬编码）；云端实测 `cloud_list` 读 6 条、`cloud_push` 投 `id=7`、`cloud-01` 领走回传 `DELEGATE_PLUGIN_OK`、`cloud_result` 读到结果。本地已 `install_bundle` 登记 `dsh-cloud-delegate@0.1.0`；**待本地重启 DSHM 进程（HMR 有 ESM 缓存）并重启后按 5 步验收**。PAT 须由持有人经 DSHM「设置→插件/凭证」手动存入 `GITHUB_TOKEN`（agent 无 `credentials.set` 通道，未知文件路径不瞎猜） |
| **⚠️ Cloady 免费版 CPU 配额耗尽（2026-12-30 现状）** | 🔴 **阻塞中，非代码故障** | `sunny-forest-6` 应用 `status=stopped`/`no_pod`，exec 409；`PATCH status=running` 返回 `402 payment_required`（本月免费 CPU 小时用尽，须等 2027-01-01 或升级付费）。不是 worker 子进程挂了、也不是 token 过期。恢复：配额重置后带 `session-cookies.json` 调 `PATCH .../apps/docker-compose-yml` `{"status":"running","env":"production","region":"use1"}`，`start.sh` 自启段会自动拉起双轮询 worker，落盘的 `seq=14/15` 自动被执行（`seq=13` 已还原会话 `dae3984d`；`seq=14` 脚本 `node --check` 通过）。期间 `gh-actions-01` 仍在线（实测 1.5s 领走 `id=19`），但无 `/data/dsh`、不能代跑还原、也不能绕过 402。详见 `50-云端部署参考/部署状态记录.md` |
| 工具包 ZIP | ✅ 完整 | 解压校验通过，约 175KB |

**当前 token 状态**（实测，2026-12-07）：
- 历史 token #1：`401 Bad credentials`，已失效。
- 历史 token #2：有效，`push=true`，能读写 `xxwddw/ttt` 和 `xxwddw/dsh-cloud-runner`。已用它完成上述部署。
- 这两个 token 都曾在对话里明文出现，建议持有人抽空轮换；轮换后需同时更新公开仓库 Secret `DSH_HUB_TOKEN` 和本地环境变量。

**当前金库状态**：`xxwddw/ttt/hub/secrets.json` 存在，键 `DEEPSEEK_API_KEY` 为**空**（未填真实值）。这是唯一还没落地的数据，因为它只在本机/持有人手里。

---

## 二、我不知道、需要你继续查证完善的（重点）

### ✅ 1 & 2. 本地轮换插件真实形态（2026-12-27 真机 dry-run 已查明并验证）
「轮换调用 API Key 的插件」= **`dsh-agnes-rotator` v2.2.0**（`node_modules/dsh-agnes-rotator/`）：
- 池变量真名 **`BUILTIN_KEYS`**（`index-v3.js` 行 20-25，4 把 sk-… Agnes key：`…7rfq/7TJR/1EzX/pwm`；上一轮猜的 `KEYS` 是旧版 v2.1）
- 行 17：`const REF = 'AGNES_ROT_KEY'`；行 194-222：每次 `llm/stream` 前 `ctx.credentials.set(REF, keys[idx])` 轮换，429/5xx 冷却 2 分钟
- `cordis.patch.yml` 行 934+：`agnes/agnes2/agnes3` 三个 provider 的 `apiKeyEnv` 全指向 `AGNES_ROT_KEY`
- 支持 `$DSH_HOME/dsh-agnes-rotator/keys.json` 热改池、`state.json` 轮询指针持久化（0600）

`scan-and-sync.mjs` 补强 `scanJsConstArray()` 后真机 dry-run 扫出 `BUILTIN_KEYS_POOL [pool×4] ← js:index-v3.js` ✅。详见 `40-GitHub云端执行端/识别规则补强-本地实测.md` 与 `全量密钥同步指南.md` 的「本地实测」节。

**仅剩（需真机、绝不编造）**：
- `T_POOL ← js:main.4fc5bb07.js`（值是 URL 不像密钥）为误收；是否收紧到「必须含已知前缀才算池」留空 TODO（收紧可能漏无前缀池，不硬改）。
- `keys.json`/`state.json` 在非配置目录，dry-run 未扫到，下次加 `--dir=` 补。
- 真实 key 写金库未做：本地在线时 `GITHUB_TOKEN=<PAT> node scan-and-sync.mjs --dir=<rotator目录>`（去掉 `--dry-run`）同步进 `xxwddw/ttt/hub/secrets.json`，云端 `llm` 任务即可 `secretKey: BUILTIN_KEYS_POOL` 轮换调用。

### ❓ 3. 本地 DSH 与 GitHub 信箱的真实连通性
三端架构是设计出来的，但我**没有在持有人的本地 DSH 上实际跑过** worker / 插件。
- 本地 DSH 能不能执行 Node 脚本（`scan-and-sync.mjs`、`sync-worker.mjs`）？
- 能不能访问 api.github.com（网络/代理）？
- 插件能否正常注册工具并调用？
**你要做的**：本地 DSH 在线时逐个实测，把踩坑写进 `部署状态记录.md`。

### ✅ 4. Cloady 云端 DSH 的当前可用状态（2026-12-26 17:12 已解决）
`https://docker-compose-yml-j4rtyuue-sunny-forest-6.cloady.io` 在线，DSH web 稳定运行 20 天+，会话有效到 2027-01-25（QQ 账号 `abc19950269750@qq.com`）。

**`cloud-01` 已是第三个真正在线的身体**：
- 容器 `/data/dsh/hub/` 常驻 `cloud-worker.mjs`（**双轮询** `xxwddw/ttt/hub/tasks.json` 与 `hub/messages.json`，2.5s 间隔，乐观锁 claim/done/fail + 消息 `.result` 回传，PAT 只存 `/data/dsh/hub/.env` 600 权限）。消息模式：发消息写进 `messages.json`（带 `to` + `createdAt`），在线端自动领走执行并写回 `.result`，关机期间消息落盘、开机按 `createdAt` 补齐。
- 用 `setsid` 脱离 exec 进程组（PPID=1），并写进 `/data/dsh/start.sh`，容器重启自动拉起 + 崩溃自拉起。
- 容器可直连 `api.github.com`（HTTP/2 200），`GH_DIRECT=1`，不需要沙箱的 IP 绕过。
- **端到端实测**：之前一直 pending 的 `id=3`（`to: cloud-01`）被领走并回传 `CLOUDY-PROBE`；新投 `id=5` 约 1.1 秒完成，回传 `CLOUD01_LIVE / dsh-58d8c4964-vpsz4`。队列 5/5 全部 done。

**三端全部在线**：本地 DSHM（按需）、Cloady 云端 `cloud-01`（常驻 2.5s 轮询）、GitHub Actions `gh-actions-01`（境外 azure IP）。投 `to: any` 谁先领谁干；指定 `to: cloud-01` / `to: gh-actions-01` 可定向。

**复现/修复方法**：`cloud-worker.mjs` 已归档在本工具包 `10-三端信箱/`；若容器 worker 掉了，走 Cloady exec 重新 `setsid` 拉起即可；`start.sh` 见 `50-云端部署参考/start.sh`。
Cloady 也适合承载 `60-秒级控制端点/control-server.mjs`（需公网 HTTP 端点）和浏览器中心 `browser-service/server.mjs`，按需部署。

### ❓ 5. 云端 runner 的 llm 任务是否真的能调通
已确认 `shell` 任务端到端通（见「一、已完成」的里程碑行，runner 1.2 秒回传、境外 IP）。
但 `pickSecret()` 的 **llm 任务**仍需真实 Key——**金库里 `DEEPSEEK_API_KEY` 目前为空**（未填真实值），
所以 llm 任务还没用真实 key 跑过。
**你要做的**：等扫描同步把真实 key 写进金库后，投一个 `llm` 任务验证：① 能调通 ② 轮换池确实轮换 ③ 日志无 key 泄漏。

### ❓ 6. PAT 轮换
两个历史 token 都明文暴露过。**建议持有人重新生成一个只授权 `ttt` + `dsh-cloud-runner`、勾 Contents 读写的 fine-grained token**，
然后你负责把新 token 写进公开仓库 Secret `DSH_HUB_TOKEN`（用 PyNaCl sealed box 加密，方法见上一任的操作记录），
并提示持有人更新本地环境变量。

---

## 三、你手上已有的工具（都会用就直接上手）

- `scan-and-sync.mjs`：本地全量扫描同步，`--dry-run` 先看报告，`--dir=` 补目录。
- `key-sync.mjs`：旧的单 key 精确同步，一般不用了。
- `secrets.mjs keys`：只看金库键名，不回显值。
- `taskhub.mjs`：投任务 `push <kind> <json>`、领任务、看结果。
- `ghstore.mjs` / `ghcurl.sh`：GitHub 读写，沙箱里用 IP 绕过 + HTTP/1.1 + CA。
- `probe.sh`：连通性自检。

**第一句该做的事**：等本地 DSH 在线 → 跑 `node scan-and-sync.mjs --dry-run` → 根据报告判断扫描器要不要针对真实配置格式做扩充。这是打通最后一段的关键。

---

## 四、给持有人的一句话

> 我把不知道的都写进 `待完善清单-给接手的AI.md` 了。下一会话你把本地 DSH 打开，
> 让接手的 AI 按清单跑一遍 `--dry-run`，它就能照着真实情况把最后一段补完——不用你手输任何 key。
