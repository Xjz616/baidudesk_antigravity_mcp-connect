# 百度网盘 MCP 插件 · Codex 与 Antigravity

基于 [baidu-netdisk/mcp](https://github.com/baidu-netdisk/mcp) 构建，支持在 Codex 和 Antigravity 中查询容量、浏览和搜索文件、分片上传、拉取到工作目录以及调用百度云端工具。两端共用一个 Node.js MCP 服务，分别管理设置和下载任务。

## 在 Codex 中安装

使用 Node.js 20 或更高版本以及支持 `codex plugin add` 和可移植插件格式的 Codex CLI。从 [GitHub Releases](https://github.com/Xjz616/baidudesk_antigravity_mcp-connect/releases/latest) 下载 `baidu-netdisk-v1.2.0.zip`，解压到长期保留的目录。在包含 `package.json` 的目录中执行以下命令，无需安装 npm 依赖。也可在克隆后的仓库根目录执行。

```bash
npm run install:codex
codex plugin list --marketplace xjz616-netdisk
```

安装脚本将本地仓库注册为插件来源，并安装 `baidu-netdisk@xjz616-netdisk`。新开一个 Codex 会话，说“查看我的百度网盘还剩多少空间”。如果旧的客户端进程尚未刷新插件，退出并重新打开 Codex。也可直接在本地 CLI 中使用。此步骤不会安装或改动 Antigravity 插件。

### 授权与数据目录

发布包不包含用户授权、个人设置或下载记录。默认 OAuth 应用标识来自[百度网盘官方个人体验授权说明](https://github.com/baidu-netdisk/mcp)。令牌由用户在本机授权后取得，保存后以明文存放在本机插件数据目录。请勿分享该目录、设置文件或带授权参数的链接。

- Codex 先使用自己的 `settings.json` 里的 `accessToken`，其次使用服务进程可见的 `BAIDU_NETDISK_ACCESS_TOKEN`。两者都没有时，会只读复用本机 `~/.gemini/antigravity/plugin_data/baidu-netdisk/settings.json` 中的桌面端授权。更新该授权后，下次调用即可读取。清除 Codex 单独保存的凭证后，其他授权来源仍可能生效。
- 如需独立授权，可以说“打开百度网盘设置”。支持 MCP Apps 的客户端会收到可视化面板。纯文本模式会返回百度授权入口和本机配置文件路径。仅在本机创建或编辑该 JSON 文件，将授权结果中的令牌写入 `accessToken` 字段。不要把回调地址、凭证或设置文件粘贴到聊天或仓库。
- Codex 使用宿主提供的 `${PLUGIN_DATA}` 存放设置和 `pull-tasks.json`。通过设置工具查看实际路径。下载目录等偏好需要单独配置。Codex 只允许通过百度官方地址 `https://mcp-pan.baidu.com/sse` 使用云端工具。
- 默认提供 16 个本地工具、4 个云端工具和 1 个设置入口。关闭 `enableSseBridge` 后新会话不再列出云端工具。文本上传兼容百度的 `file_upload_by_content` 和 `file_upload_by_text` 两种名称。分享时须提供 4 位数字或小写字母组成的提取码，有效期默认 7 天。

### 开发与卸载

修改源码、技能或插件元数据后，依次运行 `npm ci`、`npm run build`、`npm test` 和 `npm run install:codex`。构建会从根目录的 Antigravity 清单和源码生成 `dist/` 下的 [Codex 插件包](https://developers.openai.com/plugins/build/plugins)，并使用[桌面端 stdio 配置](https://developers.openai.com/plugins/deploy/desktop-only)启动。保留本地仓库可供后续更新。

```bash
codex plugin remove baidu-netdisk@xjz616-netdisk
codex plugin marketplace remove xjz616-netdisk
```

## Antigravity 插件与通用功能

1. **可视化设置与网盘管理界面（MCP App）**
   - 支持 **左侧边栏 `Plugins → 百度网盘`**（全页模式）、**右侧辅助面板 `+ → 百度网盘设置`** 以及对话调用 `open_baidu_netdisk_settings`。
   - 提供一键跳转百度 OAuth 授权、Access Token 掩码管理、实时连接测试、账号与容量进度条、分片与重名策略配置、云端 SSE 开关与可视化目录浏览器。
   - 自动跟随 Antigravity 浅色/深色主题。

2. **双引擎完整能力（16 个本地 OpenAPI 工具 + 4 个官方云端 SSE 桥接工具）**
   - **本地直连 OpenAPI**：`upload_file`（4MB+ 自动分片、MD5 校验、秒传与指数退避重试）、`smart_pull_to_workspace`（智能拉取与大小文件自动分流）、`sync_staged_downloads`（扫描桌面端下载目录并校验搬运）、`user_info`、`get_quota`、`file_list`、`file_doc_list`、`file_image_list`、`file_video_list`、`file_meta`、`file_keyword_search`、`make_dir`、`file_copy`、`file_move`、`file_rename`、`file_del`。
   - **官方云端 SSE 桥接（按需开关）**：`file_semantics_search`、`file_upload_by_url`、`file_upload_by_text`、`file_sharelink_set`。

3. **Antigravity 更新不影响插件使用**
   - 插件安装于用户全局配置目录 `~/.gemini/config/plugins/baidu-netdisk/`，与 Antigravity 安装目录及内置插件完全隔离。
   - 所有配置持久化保存在 `${PLUGIN_DATA}/settings.json`，Antigravity 客户端或 CLI 升级不会清除插件或用户凭证（同时兼容读取 `BAIDU_NETDISK_ACCESS_TOKEN` 环境变量）。
   - 打包为自包含的 Node.js 产物（`dist/server.mjs` + `dist/settings-app.html`），不依赖外部 Python 或 `uv` 环境。

## 在 Antigravity 中安装

使用 Release 压缩包时，在解压后的插件目录运行 `npm run install:local`，然后重新打开 Antigravity。也可通过以下方式从源码安装。

### 方式一：通过 Antigravity CLI 直接安装（推荐）

```bash
git clone https://github.com/Xjz616/baidudesk_antigravity_mcp-connect.git
agy plugin install ./baidudesk_antigravity_mcp-connect
```

### 方式二：源码构建并安装到全局插件目录

```bash
git clone https://github.com/Xjz616/baidudesk_antigravity_mcp-connect.git
cd baidudesk_antigravity_mcp-connect
npm install
npm run build
npm run install:local
```

## 在 Antigravity 中获取与配置百度网盘 Access Token

1. 在 Antigravity 左侧边栏打开 **Plugins → 百度网盘**，或在对话中让 Agent 打开「百度网盘设置」。
2. 点击 **「1. 发起百度授权」**，在浏览器中登录百度账号并确认授权。
3. 复制浏览器跳转地址栏中的 `access_token=...` 参数值，粘贴到设置界面的输入框中，点击 **「保存设置」** 与 **「测试连接」** 即可热生效。

> 个人体验授权与管理参考官方仓库说明：[baidu-netdisk/mcp](https://github.com/baidu-netdisk/mcp)。如需长期稳定使用，建议在百度网盘开放平台申请企业开发者应用。

## 智能拉取到工作目录（大小文件自动分流）

当需要从百度网盘拉取单个文件、多个分散文件或整个目录到本地工作目录时，插件会自动按文件大小分流：

1. **小文件（<= 体积上限，默认 50 MB）**：通过 OpenAPI `dlink` 直链（自动跟随 302 并携带 `User-Agent: pan.baidu.com`）流式下载到本地工作目录，支持断点清理、超时保护与指数退避重试。
2. **大文件（> 体积上限）**：自动在云端归集根目录（默认 `/_antigravity_download_queue/task_...`）创建任务子目录并云端秒复制归集，同时生成网页端直达链接与持久化搬运任务（`${PLUGIN_DATA}/pull-tasks.json`）。
3. **客户端下载与自动搬运**：
   - 在设置页填写 **「百度网盘桌面端固定本地下载目录」** 的绝对路径。
   - 使用百度网盘桌面客户端下载云端归集目录。
   - 在浏览器「大文件待搬运任务」点击 **「一键检查并搬运已完成文件」**（或让 Agent 调用 `sync_staged_downloads`），插件会自动跳过 `.baiduyun.p.downloading` / `.downloading` / `.tmp` 临时文件并校验文件大小一致后，按设置的 `move` / `copy` 模式搬运到目标工作目录。

### 新增持久化配置项

| 配置项 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `directDownloadMaxMb` | `50` | 单文件直拉体积上限（MB） |
| `localConflictStrategy` | `skip` | 本地重名文件处理策略：`skip`（跳过）/ `rename`（追加序号）/ `overwrite`（覆盖） |
| `clientDownloadDir` | `""` | 百度网盘桌面端固定本地下载目录 |
| `cloudQueueRoot` | `/_antigravity_download_queue` | 云端临时归集根目录 |
| `clientMoveMode` | `move` | 本地搬运方式：`move`（移动，支持跨盘符）/ `copy`（复制） |
