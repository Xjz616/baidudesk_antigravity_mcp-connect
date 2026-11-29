---
name: baidu-netdisk
description: >-
  操作百度网盘（文件浏览、搜索、上传、管理、容量查询）并打开百度网盘可视化设置界面。
  当用户需要管理百度网盘文件、上传本地文件、查询网盘容量或配置百度网盘 Access Token 时使用。
---

# 百度网盘 MCP 插件使用指南

## 1. 可视化设置与网盘管理界面
- 调用 `open_baidu_netdisk_settings` 打开内嵌的可视化设置与网盘浏览器界面（支持可选参数 `tab`: `"settings" | "browser" | "tools"`）。
- 用户也可以从 Antigravity 左侧边栏 **Plugins → 百度网盘**，或右侧辅助面板 **`+` → 百度网盘设置** 直接打开。
- 当接口返回未配置 `access_token` 或凭证已过期时，请立即调用 `open_baidu_netdisk_settings`（`tab: "settings"`）引导用户在可视化界面中一键授权并保存配置。

## 2. 本地与云端工具清单

### 本地直连 OpenAPI 工具（14 个）
- **用户信息与容量**：`user_info`、`get_quota`
- **文件列表与详情**：
  - `file_list`（`dir` 默认 `"/"`，可选 `page`、`num`）
  - `file_doc_list`、`file_image_list`、`file_video_list`
  - `file_meta`（`fsids` 数组，最多 10 个）
- **搜索**：`file_keyword_search`（`key` 关键词、`dir` 默认 `"/"`）
- **目录与文件管理**：
  - `make_dir`（`path` 绝对路径，可选 `rtype`）
  - `file_copy`、`file_move`、`file_rename`、`file_del`
- **本地分片上传**：
  - `upload_file`（`local_file_path` 本地文件路径，可选 `remote_path` 网盘目标路径；未指定时默认上传至可视化设置中的默认目录 `/来自：mcp_server`，大于分片阈值自动 4MB 分片并支持指数退避重试）

### 官方云端 SSE 桥接工具（4 个，按需开启）
当可视化设置中开启「云端 SSE 桥接」时，可使用：
- `file_semantics_search`：自然语言语义检索网盘文件
- `file_upload_by_url`：通过 URL 离线上传文件到网盘
- `file_upload_by_text`：通过纯文本内容生成并上传文件到网盘
- `file_sharelink_set`：创建文件分享链接与提取码

## 3. 路径与参数规范
- 所有网盘远程路径必须以 `/` 开头（例如 `/来自：mcp_server/report.pdf`）。
- `file_copy` / `file_move` / `file_rename` / `file_del` 的 `filelist` 均为 JSON 数组或结构化数组；执行 `file_del` 前必须先向用户确认完整路径。
