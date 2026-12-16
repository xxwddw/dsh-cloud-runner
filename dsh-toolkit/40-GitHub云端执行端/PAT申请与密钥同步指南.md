# PAT 是什么 + 怎么让本地 DSH 一键同步 API Key

## 一、PAT 是什么？（30 秒看懂）

**PAT = Personal Access Token，个人访问令牌。** 你可以把它理解成：

> GitHub 发给程序用的"专用密码/门卡"。

- 你在网页上登录 GitHub 用的是**账号 + 密码**；
- 但脚本、CI、云端 runner 这些**程序**没法填网页验证码，它们就用 **PAT** 代替密码去访问你的仓库；
- PAT 上可以**精确勾选权限**（比如"只能读写 ttt 这个仓库的文件"），而且**随时能作废重建**，比把账号密码交出去安全得多。

在我们的架构里：

| 东西 | 是什么 | 放哪里 |
| --- | --- | --- |
| **DeepSeek API Key**（`sk-xxx`） | 真正花钱的业务密钥，调 DeepSeek 用 | 私有仓库 `xxwddw/ttt` 的 `hub/secrets.json` |
| **PAT**（门卡） | 用来读写私有仓库金库的"钥匙" | 本地 DSH 环境变量 + 公开仓库 Actions Secret |

**一句话**：API Key 是保险箱里的钱，PAT 是开保险箱的钥匙。云端要花钱得有钥匙，但钥匙本身不是钱。

⚠️ **重要**：PAT 曾经明文出现在我们的聊天里。按安全规范，**在用新的之前，先去 GitHub 把旧的几个全部删掉（Revoke）**，重新申请一个干净的。

---

## 二、怎么申请 PAT（照着点，新手友好）

1. 浏览器打开 GitHub，登录你的账号 `xxwddw`，点**右上角头像** → **Settings（设置）**。
2. 左侧菜单拉到**最底部**，点 **Developer settings（开发者设置）**。
3. 点 **Personal access tokens** → **Tokens (classic)**。
4. 点右上角 **Generate new token** → **Generate new token (classic)**。
5. 页面设置：
   - **Note（名字）**：填 `dsh-hub`，方便以后认出来。
   - **Expiration（有效期）**：选 `90 days` 或 `No expiration`（长期跑建议后者）。
   - **权限勾选**：找到 **`repo`** 这一项，**勾上它整组**（里面包含 `repo:status`、`repo_deployment`、最重要的 **`Contents: read and write`**）。私有仓库文件的读写就靠这个。
6. 拉到最底部点 **Generate token**。
7. **立刻复制那串 `ghp_...` 开头的字符串**——它只显示这一次，关掉页面就再也看不到了。先粘到备忘录里。

> 想更安全可以改用 **Fine-grained tokens**：只授权 `xxwddw/ttt` 一个仓库，权限勾 `Contents: read and write`。适合你这种"只给一把专用门卡"的场景。

---

## 三、让本地 DSH 自己把 API Key 同步上去（推荐）

本地 DSH 本来就配着 `DEEPSEEK_API_KEY`（它靠这个 Key 才能运行）。与其把 Key 贴给我、我再手动填，不如**让本地 DSH 自己读自己的 Key，直接推到私有金库**——Key 不经过聊天窗口，也不进公开仓库。

### 步骤

1. 把 `key-sync.mjs` 拷到本地 DSH 能执行 Node 的目录（和 `ghstore.mjs` 放一起，或任意目录——它零依赖）。

2. 确认本地 DSH 环境里能读到 Key。三种方式任选其一：
   - Key 已在环境变量 `DEEPSEEK_API_KEY` 里（最常见）→ 什么都不用做；
   - Key 写在 `~/.env` 里，格式 `DEEPSEEK_API_KEY=sk-xxx` → 什么都不用做；
   - 都不行就用 stdin 传（不留 shell 历史）：
     ```bash
     printf '%s' 'sk-你的真实key' | GITHUB_TOKEN=ghp_你的token node key-sync.mjs --stdin
     ```

3. 执行同步（Key 在环境变量/.env 里时）：
   ```bash
   GITHUB_TOKEN=ghp_你的token node key-sync.mjs
   ```

4. 看到这样的输出就成功了（**Key 值不会出现在输出里**）：
   ```json
   {
     "ok": true,
     "repo": "xxwddw/ttt",
     "file": "hub/secrets.json",
     "key": "DEEPSEEK_API_KEY",
     "rounds": 1,
     "note": "DEEPSEEK_API_KEY 已同步到 xxwddw/ttt/hub/secrets.json。Key 值全程未打印；云端 runner 下次任务会从金库读取。"
   }
   ```

### 验证是否真的写进去了（只看键名，不回显值）

```bash
GITHUB_TOKEN=ghp_你的token node secrets.mjs keys
```

应该能看到 keys 列表里出现 `DEEPSEEK_API_KEY`。

---

## 四、还有一步：把 PAT 配进公开仓库（给云端 runner 用）

上面这把 PAT 现在只在你本地手里。云端 Actions 要读私有金库，也得有一把钥匙：

1. 打开公开仓库 `xxwddw/dsh-cloud-runner` → **Settings** → **Secrets and variables** → **Actions**。
2. 点 **New repository secret**，名字填 `DSH_HUB_TOKEN`，值粘贴刚才那串 `ghp_...`。
3. 保存。workflow 里已经写好了 `GITHUB_TOKEN: ${{ secrets.DSH_HUB_TOKEN }}`，会自动读到。
4. 确认 Actions 已启用：仓库 **Actions** 标签页，若提示 workflow 被禁用，点 **Enable workflows**。

---

## 五、整体数据流（Key 走的路）

```
本地 DSH 的 DEEPSEEK_API_KEY（环境变量/.env）
        │  key-sync.mjs 读取，用 PAT 开门
        ▼
私有仓库 xxwddw/ttt  hub/secrets.json        ← 只有持 PAT 的人能看到
        │  云端 runner 运行时用 secrets.mjs 读到内存
        ▼
GitHub Actions（公开仓库，只出算力，零隐私落地）
        │  调 DeepSeek API，结果全程 redact 脱敏
        ▼
任务结果写回私有信箱
```

**Key 从头到尾没有经过聊天窗口，也没有落进公开仓库。** 这就是你要的隐私隔离。

---

## 六、常见问题

- **报 `Bad credentials` / 403** → token 错了、过期了，或者没勾 `repo` 权限。重新申请一个确认勾选。
- **报 `Not Found`（404）** → 仓库名不对，或 token 没权限访问 `xxwddw/ttt`。
- **网络连不上 api.github.com** → 在你这台机器的 shell 里先 `curl https://api.github.com` 试试；公司网络可能要代理。
- **想换 Key**：直接重跑一次脚本，它会覆盖同一个键，其它键保留。
