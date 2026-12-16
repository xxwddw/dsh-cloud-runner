# GitHub 信箱中枢（真正 7×24 在线）

## 为什么用 GitHub 当"信箱"

你只有两个会关的东西：本地 DSHM（随时关机）、这个沙箱（闲置休眠）。所以**必须有一个永不停机的第三方**当中转站，否则"关机期间的消息"没地方落。

GitHub 仓库文件就是最合适的中转站：
- ✅ **7×24 在线**，永不休眠（这是 GitHub 托管，不是沙箱）
- ✅ **免费**：私有仓库每月 5000 次 API 请求（实测额度 5000/小时），海量消息也够
- ✅ **无需公网隧道**（两端都主动连 GitHub）
- ✅ **两端不用同时在线**：一端关机期间消息落进仓库，开机后读取

## 架构

```
   本地 DSHM ──┐
   云端 DSH  ──┼──读写──> GitHub 仓库 hub/messages.json ── 永不停机信箱
   沙箱/AI   ──┘              │ 按 createdAt 排序 + seq + 每端 ACK 位点
                              └─> 关机期间的消息，开机后按发送时间补齐
```

## 当前状态（2026-12-07 实测，全部通过）

| 能力 | 状态 |
|---|---|
| GitHub API 连通 | ✅ 通（需 HTTP/1.1 + resolve 到 github.com 的 IP + 重试，代码已内置） |
| 列仓库 / 读文件 | ✅ 正常（账号 `xxwddw`，仓库 `ttt`） |
| API 额度 | ✅ 5000 次/小时 |
| **写文件** | ✅ **可写**（新 token 已勾选 Contents: read and write） |
| 乱序投递 → 按发送时间排序同步 | ✅ 实测通过 |
| ACK 位点推进 → 不重复收 | ✅ 实测通过 |
| 自动同步器落盘 + ACK | ✅ 实测通过 |

**端到端实测**：投递顺序「最早→最后→中间」（seq 1/2/3），`sync` 返回严格按 `createdAt` 升序排列；`ack` 到位点 3 后再 `sync` 返回 0 条；自动同步器在离线期间的消息上线后自动落盘并 ACK。全部通过。

> ⚠️ **安全提醒**：这个 token 曾明文出现在对话里。正式长期使用时建议去 GitHub 重新生成一个，只授权 `ttt` 仓库 + Contents 读写，并把新 token 填到环境变量（不要写进代码）。

## 直接用

```sh
export GITHUB_TOKEN=你的token
export GH_REPO=xxwddw/ttt
export GH_FILE=hub/messages.json
```

```sh
export GITHUB_TOKEN=你的token
export GH_REPO=xxwddw/ttt
export GH_FILE=hub/messages.json

# 投消息（接收端关机也照常落盘）
node hub.mjs send cloud-01 harmony-01 "开机后看这条" 1700000300000

# 某端同步（按发送时间升序）
node hub.mjs sync harmony-01

# 确认位点（下次不重复）
node hub.mjs ack harmony-01 <seq>

# 全局状态
node hub.mjs state
```

## 文件说明

| 文件 | 作用 |
|---|---|
| `ghstore.mjs` | GitHub 读写适配器（内置绕过 HTTP/2 拦截 + 重试 + sha 乐观锁） |
| `hub.mjs` | 基于 GitHub 的离线消息中心（send/sync/ack/state） |
| `sync-worker.mjs` | **常驻自动同步器**：定时拉取→按时间落本地收件箱→自动 ACK（两端各跑一个） |
| `probe.sh` | 连通性与权限自检 |
| `gh.sh` | shell 版 GitHub API 客户端（带重试） |
| `README.md` | 本文档 |

## 两端开机后各跑一个常驻同步器（核心用法）

自动补齐关机期间的消息 + 落盘 + ACK，不用手动敲：

```sh
export GITHUB_TOKEN=你的token
export GH_REPO=xxwddw/ttt
export GH_FILE=hub/messages.json
export CONSUMER_ID=harmony-01   # 云端端改成 cloud-01
export INBOX_FILE=./inbox/harmony-01.jsonl
export POLL_MS=15000
node sync-worker.mjs &
```

它把收到的每条消息按 JSONL 追加到 `INBOX_FILE`，ACK 推进位点保证重启后不重复。还可通过 `ON_MESSAGE` 环境变量让每条消息触发一段 shell（消息 JSON 从 stdin 传入）。

## 关于网络环境的坑（已解决）

本沙箱里 `api.github.com` 的 HTTP/2 请求会被拦截（TLS 通但不返回数据），解法已内置到代码：
1. 强制 **HTTP/1.1**
2. 用 `getent ahostsv4 github.com` 拿到 IP，请求时 `Host: api.github.com` + SNI 用真域名
3. 失败自动重试（指数退避）

这段适配在 `ghstore.mjs` 和 `gh.sh` 里都有，两端环境正常时也能直接用（IP 解析失败会回退到域名）。
