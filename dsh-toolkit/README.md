# DSH 全栈工具包（本地 + 双云端）

> **一个 AI，三个身体，按环境优势穿梭干活。** 本地 DSHM、Cloady 云端 DSH、GitHub Actions 云端，三方共享一个"永不停机的信箱"协同：谁在线谁领活，一端关机其它端接手，关机期间的消息开机后按发送时间补齐。

## 一、这套东西解决什么

你真正的需求不是"借浏览器"，而是让同一个 AI 能在不同环境里干活：

| 执行端 | 环境优势 | 典型任务 |
|---|---|---|
| 本地 DSHM（鸿蒙） | 碰得到本地文件、软件、登录态 | 读写本地文件、操作本地程序 |
| Cloady 云端 DSH | 24h 在线容器、有公网 | 挂机、对外服务、联网下载 |
| GitHub Actions 云端（新增） | **2核/7GB、公开仓库免费不限时长** | 编译、下载、跑脚本、定时批量重活 |

 三个难点各有一个解法：

1. **本地没浏览器** → 浏览器外包成 HTTP 服务（`20-浏览器桥接`），本地只发指令。
2. **三端要协同、一端会关机** → GitHub 仓库当永不停机信箱（`10-三端信箱`），消息落盘 + 任务队列 + 每端 ACK 位点。
3. **要第二个云端算力 + 隐私不能泄露** → GitHub Actions 跑在**公开仓库**（只出 CPU/内存、免费不限时长），信箱**和所有密钥**锁在**私有仓库**。公开仓库零隐私落地：API Key 只在 runner 运行时读到内存、用完即弃、日志脱敏。详见 `40-GitHub云端执行端/隐私隔离说明.md`。

## 二、目录结构（按这个顺序读）

```
DSH全栈工具包/
├── README.md                    ← 你正在读的总览
├── 00-先读我-给AI.md            ← ★ 接手的 AI 先读这个，含原理+分工+怎么继续干
├── 10-三端信箱/                 ← 核心：GitHub 仓库当信箱（消息+任务队列）
│   ├── ghstore.mjs              GitHub 存储适配器（连接绕过+重试+乐观锁）
│   ├── hub.mjs                  离线消息中心 send/sync/ack/state
│   ├── taskhub.mjs              三端共享任务队列 push/claim/done/fail
│   ├── sync-worker.mjs          常驻消息同步器（开机跑，自动补消息+ACK）
│   ├── secrets.mjs              密钥金库读取器（隐私隔离核心）
│   ├── push-repo.mjs            通过 API 推代码到 GitHub（git 协议被拦时用）
│   ├── probe.sh / gh.sh / ghcurl.sh  权限自检 / shell API 客户端（ghcurl 带CA+重试）
│   ├── deploy-vault.sh          一键部署：金库写私有仓库+代码推公开仓库
│   ├── 隐私隔离说明.md          ★ 私钥进私有仓库、公开仓库只出算力
│   ├── 三端架构.md              ★ 三端怎么分工、GitHub 沙箱规格、连接模式
│   ├── 插件编写教程.md          ★ 怎么自己写 DSH 插件
│   └── .github/workflows/       Actions workflow 样例
├── 20-浏览器桥接/               ← 浏览器外包服务 + 通用客户端 + 双端 worker
│   ├── README.md               总览（先读 docs/README-先读我.md）
│   ├── browser-service/         server.mjs（真浏览器+队列+消息三合一）、client.mjs
│   ├── dsh-plugin/              浏览器桥接插件本体
│   ├── worker.mjs / msg.mjs / sync-worker.mjs
│   ├── refresh_url.sh           隧道地址自动发现
│   └── docs/                    原理/安装/接口/架构 四份文档
├── 30-DSH插件/                  ← 插件单独抽出，方便直接安装/仿写
│   ├── browser-bridge/          现成的浏览器插件（package.json+patch+index.mjs）
│   ├── 插件安装指南.md          怎么装进 DSH/DSHM
│   └── 编写新插件教程.md        怎么从零写一个新插件
├── 40-GitHub云端执行端/         ← 第二个云端（公开仓库只出算力，私有仓库存隐私）
│   ├── gh-actions-worker.mjs    Actions 里跑的执行器（运行时读密钥到内存→执行→脱敏交结果）
│   ├── secrets.mjs              ★ 密钥金库读取器（只列键名/脱敏/用完清除）
│   ├── .github/workflows/       dsh-cloud-worker.yml（定时拉起配置）
│   ├── 隐私隔离说明.md          ★ 为什么私钥进私有仓库、密钥如何流转、怎么配置
│   ├── 部署说明.md              Secret PAT 配置 + 公开/私有仓库分工
│   └── 三端架构.md
└── 50-云端部署参考/             ← Cloady 上 DSH 的 compose 与踩坑记录
```

## 三、快速开始（接手 AI 必看）

### 1. 先确认凭证

- 用户 PAT（环境变量 `GITHUB_TOKEN`），需勾选 **Contents: read and write**，只授权信箱仓库。
- 信箱仓库：`GH_REPO=xxwddw/ttt`，文件 `hub/messages.json`（消息）、`hub/tasks.json`（任务）。
- 跑 `GITHUB_TOKEN=xxx ./10-三端信箱/probe.sh` 自检，出现"写权限: ✅ 可写"即 OK。

> ⚠️ 曾用于搭建的 PAT 明文出现在对话里，长期用务必重新生成一个。

### 2. 三端各自连信箱

```sh
export GITHUB_TOKEN=你的token
export GH_REPO=xxwddw/ttt

# 投个任务（shell 重活丢给在线的云端）
GH_FILE=hub/tasks.json node 10-三端信箱/taskhub.mjs push shell '{"command":"uname -a"}' any

# 某端领活执行
GH_FILE=hub/tasks.json node 10-三端信箱/taskhub.mjs claim cloud-01

# 查消息 / 自动同步
GH_FILE=hub/messages.json node 10-三端信箱/hub.mjs state
CONSUMER_ID=harmony-01 node 10-三端信箱/sync-worker.mjs &
```

### 3. 启用 GitHub Actions 第二云端

已创建公开仓库 `xxwddw/dsh-cloud-runner` 并推送好代码（tools/ 两个脚本 + workflow）。启用只需一步：在该公开仓库 Settings → Secrets → Actions 新建一个 secret `DSH_HUB_TOKEN`，值填有私有信箱 `xxwddw/ttt` 读写权限的 PAT（GITHUB_TOKEN 只读不到别的私有仓库）。cron 每 6 小时拉起，空闲不退出。详见 `40-GitHub云端执行端/部署说明.md`。

## 四、实测结论（2026-12-07）

| 能力 | 状态 |
|---|---|
| GitHub 信箱读/写/权限自检 | ✅ 全通 |
| 乱序消息按发送时间排序同步 | ✅ |
| ACK 位点推进、不重复收 | ✅ |
| 三端任务队列互斥认领（两 worker 各领各的） | ✅ |
| 任务崩溃 fail 退回、别端接手 | ✅ |
| 自动同步器上线补消息 + ACK | ✅ |
| GitHub Actions workflow 配置 | ✅ 已就绪（需放进仓库触发） |

## 五、安全与边界

- **源码里没有硬编码 token**，全部走环境变量；`demo123` 仅作文档示例。
- GitHub Actions 无持久状态、无登录态，适合无状态重活；要登录态的浏览器活靠浏览器桥接服务。
- 执行器跑公开仓库（免费不限分钟、空闲不退出），信箱放私有仓库（数据不公开）——职责分离。
- 跨仓库访问私有信箱需 PAT 存 Secret；PAT 曾明文出现在对话里，长期用请重新生成。
- 免费隧道地址会轮换，浏览器桥接的 `bridge_url.txt` 由刷新脚本自动更新，别写死。
