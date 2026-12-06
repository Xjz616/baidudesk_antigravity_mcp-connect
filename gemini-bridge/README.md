# Baidu Netdisk MCP — Gemini 远程连接方案（永久域名 + 轻量 OAuth 2.1）

本目录（`gemini-bridge/`）将本项目的百度网盘本地 Stdio MCP 服务（`dist/server.mjs`）封装为 **Streamable HTTP MCP 服务**，并通过 **Cloudflare Named Tunnel 独立子域名 + 标准 MCP OAuth 2.1** 安全接入 Gemini 客户端。

> **安全提示**：本方案仅限个人自用。切勿将公网地址、`config.json`、`mcp-oauth-passphrase.txt` 或 `oauth-store.json` 分享给第三方或提交至 Git 仓库。

## 架构总览

```text
Gemini 客户端
   │  HTTPS (TLS 1.3) + 标准 MCP OAuth 2.1 Bearer Token
   ▼
Cloudflare Edge (pan.<你的域名>)
   │  Cloudflare Named Tunnel（可与 Master Hub / Colab 共用同一个 cloudflared 进程，独立子域名路由直连 28792）
   ▼
本机 127.0.0.1:28792 (gemini-bridge/bridge-daemon.mjs + mcp-oauth21.mjs)
   │  stdio MCP (单次调用超时 600s，复用本机 baidu-netdisk 插件登录凭据)
   ▼
../dist/server.mjs (--data-dir ~/.gemini/antigravity/plugin_data/baidu-netdisk)
```

## 前置条件

1. **Node.js >= 20**。
2. 已在本项目根目录完成构建与本地授权（确认存在 `dist/server.mjs` 且已通过插件面板完成百度网盘 OpenAPI 授权）。
3. 拥有已托管至 Cloudflare 的域名与运行中的 **Cloudflare Named Tunnel**。

## 部署步骤（4 步完成）

### 第 1 步：安装桥接依赖
```bash
cd gemini-bridge
npm install
```

### 第 2 步：配置 `config.json` 与授权口令
1. 复制 `config.example.json` 为 `config.json`：
   - `port`：默认 `28792`
   - `publicDomain`：填入分配给百度网盘的子域名（如 `pan.example.com`）
   - `secretPath`：生成 32 位十六进制随机路径（如 `/mcp-` + `node -e "console.log(require('crypto').randomBytes(16).toString('hex'))"`）
   - `oauthEnabled`：保持 `true`
   - `dataDir`：留空即自动复用 `~/.gemini/antigravity/plugin_data/baidu-netdisk`（也可填写自定义数据目录）
2. 首次启动会自动在 `gemini-bridge/mcp-oauth-passphrase.txt` 生成 16 位本机授权口令（也可提前用记事本改成自己好记的密码）。

### 第 3 步：在 Cloudflare Named Tunnel 添加独立子域名路由
登录 [Cloudflare Zero Trust 控制台](https://one.dash.cloudflare.com/) → **网络（Networks）→ 隧道（Tunnels）** → 打开你的隧道 → **路由（Routes）→ 添加路由（已发布的应用程序）**：
- **子域名**：`pan`
- **域**：选择你的域名（如 `example.com`）
- **Service URL**：`http://127.0.0.1:28792`

### 第 4 步：启动并验证
1. Windows 双击 `gemini-bridge/start-bridge.vbs` 后台无黑框启动（或在终端运行 `npm start`）。
2. 验证公网健康与 OAuth 2.1 发现端点（应返回 `HTTP 200`）：
```powershell
Invoke-WebRequest "https://pan.example.com/health" -UseBasicParsing
Invoke-WebRequest "https://pan.example.com/.well-known/oauth-protected-resource" -UseBasicParsing
```
3. 不带 Token 访问 `https://pan.example.com/mcp-<你的secretPath>` 应返回 `HTTP 401`（说明 OAuth 2.1 门禁已生效）。

## 在 Gemini 客户端接入

1. 在 Gemini 客户端的 **MCP / 扩展连接器设置** 中添加远程 MCP 服务器：
   - **名称**：`Baidu Netdisk`
   - **网址**：`https://pan.example.com/mcp-<你的secretPath>`
   - **认证方式**：保持默认（自动识别 OAuth 2.1）
2. 弹出中文授权页后，输入 `gemini-bridge/mcp-oauth-passphrase.txt` 中的本机口令并点击 **「批准授权」**（按回车也可），之后自动续期无需重复输入。

## 日常维护

- **修改授权口令**：直接编辑 `gemini-bridge/mcp-oauth-passphrase.txt` 立即生效。
- **一键吊销所有旧令牌**：删除 `gemini-bridge/oauth-store.json` 并重启 `28792` 进程。
- **开机自启**：将 `gemini-bridge/start-bridge.vbs` 的快捷方式放入 Windows 启动文件夹（`Win+R` → `shell:startup`）。
