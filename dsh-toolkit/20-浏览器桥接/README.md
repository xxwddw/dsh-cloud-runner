# DSH 双端桥接套件（云端 + 鸿蒙 DSHM）

> 这套东西的真正目标：**让同一个 AI 拥有云端和本地两个"身体"，能按任务需要在两端之间来回穿梭，在哪端干合适就在哪端干。**
>
> 云端和本地是两套不同的环境（系统、文件、网络位置、权限都不同）：云端有公网、真浏览器、算力和常驻能力；本地有本地文件、内网设备、本地软件和硬件。该在云端干的活就在云端干（下载云端资源、跑常驻服务、过人机验证），该在本地干的活就在本地干（读写本地文件、操作本地软件/硬件）。
>
> 浏览器外包只是这套体系里的**一种**跨端能力：把真浏览器集中到一台机器上包成 HTTP 服务，让没浏览器的端也能用。任务队列和离线消息中心负责两端协同——谁在线谁干、关机期间的消息按发送时间补发。
>
> 本文面向接手的 AI。读完 README + `docs/给AI的原理说明.md` 就能理解全局并继续干活。

---

## 一、这个包里有什么

| 路径 | 作用 |
|---|---|
| `docs/README-先读我.md` | 给 AI 的导读：先读哪些、各文件关系 |
| `docs/给AI的原理说明.md` | **原理**：为什么这么设计，死循环怎么拆的，数据流怎么走 |
| `docs/插件安装指南.md` | **怎么装**：把远程浏览器插件装进 DSH / DSHM 的完整步骤 |
| `docs/接口速查.md` | 所有 HTTP 接口、消息字段、任务类型 |
| `docs/架构方案.md` | 实战记录：踩坑、实测结果、部署命令 |
| `browser-service/server.mjs` | 远程浏览器服务 + 任务队列 + 离线消息中心（核心，跑在有真 Chrome 的机器上） |
| `browser-service/client.mjs` | 命令行客户端：health/open/js/content/click/type/tabs/cookies |
| `dsh-plugin/` | DSH 插件本体（package.json + cordis.patch.yml + src/index.mjs） |
| `worker.mjs` | 双端通用任务 worker（领任务→执行→交结果，互为热备） |
| `msg.mjs` | 离线消息 CLI：send / sync / ack / state / messages |
| `sync-worker.mjs` | 离线消息自动同步器：开机常驻，按发送时间补齐并落本地收件箱 |
| `test-offline-sync.mjs` | 端到端自检脚本（排序/去重/隔离/重启持久化） |
| `refresh_url.sh` + `bridge_url.txt` | 隧道地址自动发现与刷新 |

`../dsh-cloady/` 是云端 DSH 在 Cloady 的部署记录（compose + 状态文档），一并附上作参考。

---

## 二、四句话理解架构

```
① 一个 AI 两个身体   同一个 AI 在云端和本地都能干活，按环境优势选在哪端执行。
② 浏览器能外包      真 Chrome 跑在一台机器上，包成 HTTP 服务；没浏览器的端只发 HTTP。
③ 任务进队列        两个 worker 连同一个中心，谁在线谁领；一端关机，另一端接着干。
④ 消息能补发        消息落盘 + 全局序号 + 按发送时间排序 + 每端 ACK 位点；关机期间的消息开机后自动补齐。
```

### 为什么需要一个"一直开机的机器"？（回答一个常见疑问）

有人会问：**云端不就是一直开机的吗，为什么还要单独一台"常开机器"？**

这两个"云端"不是一回事，要分清楚：

- **云端 DSH**（部署在 Cloady 上的那个）= 一个跑在别人服务器容器里的 **AI 执行端**。它虽然常开，但它是个受限容器：免费额度、会重建、域名会变、**装不了真 Chrome**（1GB 卷装不下 Chrome + 组件）。它是"干活的身体"，不是"浏览器中枢"。
- **中心节点**（server.mjs + 真 Chrome）= 一套要你自己掌控的**浏览器中枢**。它必须能装 Chrome、能开隧道、能长期不休眠，所以才说"选一台一直开机的机器"。

什么时候云端 DSH 可以兼任中枢？**只有当云端那台机器是一台你能完全控制的云主机（VPS），而不只是 Cloady 免费容器时**。当前这套方案里，中枢跑在这个沙箱上（沙箱会休眠，所以长期用建议换成常开云主机或你自己的常开电脑）。

> 一句话：不是"云端能不能常开"的问题，而是"哪台机器能装真 Chrome + 开公网隧道 + 长期在线"的问题——那台机器才是中枢。云端 DSH 和本地 DSHM 都只是连到它上面的执行端。

---

## 三、快速开始（按角色）

### 如果你是"有浏览器的那台机器"（中心节点）

```sh
# 1. 启动带 CDP 的 Chrome（9223 端口），并登录好需要的账号
# 2. 启动桥接服务
cd browser-service
PORT=8787 BRIDGE_TOKEN=你的密钥 CDP_HTTP=http://127.0.0.1:9223 node server.mjs &

# 3. 把 8787 暴露到公网（localhost.run / cloudflared 命名隧道等）
ssh -R 80:localhost:8787 localhost.run
# 后台跑地址刷新，让两端自动跟上轮换的公网地址
BRIDGE_TOKEN_HEADER="Bearer 你的密钥" ./refresh_url.sh /tmp/lhr.log &
```

### 如果你是"没浏览器的端"（鸿蒙 DSHM / 云端 DSH）

```sh
export BRIDGE_URL=$(cat bridge_url.txt)      # 或填当前公网地址
export BRIDGE_TOKEN=你的密钥

# 装插件 → 让 DSH 的 AI 获得 browser_* 工具，详见 docs/插件安装指南.md

# 任务 worker（后台常驻，做浏览器活儿）
WORKER_ID=harmony-01 node worker.mjs &

# 离线消息自动同步器（后台常驻，开机自动补齐消息）
CONSUMER_ID=harmony-01 INBOX_FILE=./inbox/harmony-01.jsonl node sync-worker.mjs &
```

---

## 四、重要约束（别踩坑）

1. **密钥**：所有接口（除测试）都要 `Authorization: Bearer <BRIDGE_TOKEN>`，两端必须与服务端一致。示例里用 `demo123`，实际请改。
2. **公网地址会变**：免费隧道地址会轮换，以 `bridge_url.txt` 为准，`refresh_url.sh` 每 30 秒自动刷新。
3. **DeepSeek API Key 不在包里**：这是唯一必须由账号持有人提供的东西，不要向用户索要后写死进代码，也不要编造。
4. **Node 版本**：服务端需要 Node 22+（用到内置 `fetch` / `WebSocket`）；客户端/worker 需 Node 18+。
5. **零依赖**：所有 JS 脚本只用 Node 内置模块，无需 `npm install`。

---

## 五、自检

```sh
node test-offline-sync.mjs     # 全部断言通过 = 离线消息机制正常
curl -H "Authorization: Bearer $BRIDGE_TOKEN" "$BRIDGE_URL/health"
curl -H "Authorization: Bearer $BRIDGE_TOKEN" "$BRIDGE_URL/msg/state"
```
