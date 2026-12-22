import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { BaiduNetdiskClient } from './baidu-api.mjs';
import { PullManager, PullTaskStore } from './pull-manager.mjs';
import { DEFAULT_SSE_ENDPOINT, desktopDataDir, redactCredentials, resolveDataDir, SettingsStore } from './settings.mjs';
import { CLOUD_TOOL_DEFS, SseBridgeManager } from './sse-bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SETTINGS_APP_URI = 'ui://baidu-netdisk/settings.html';
export const SETTINGS_APP_MIME = 'text/html;profile=mcp-app';

function loadSettingsAppHtml() {
  const candidates = [
    process.env.BAIDU_NETDISK_APP_HTML,
    path.join(__dirname, 'settings-app.html'),
    path.resolve(__dirname, '../../dist/settings-app.html'),
  ].filter(Boolean);

  for (const file of candidates) {
    if (fs.existsSync(file)) {
      return fs.readFileSync(file, 'utf8');
    }
  }
  return `<!doctype html><html><body style="font-family:sans-serif;padding:24px;"><h2>百度网盘设置界面未构建</h2><p>请先运行 <code>npm run build</code> 生成 settings-app.html。</p></body></html>`;
}

function okResult(text, structuredContent = undefined) {
  const res = {
    content: [{ type: 'text', text }],
  };
  if (structuredContent !== undefined) {
    res.structuredContent = structuredContent;
  }
  return res;
}

function errResult(message, structuredContent = undefined) {
  const res = {
    isError: true,
    content: [{ type: 'text', text: message }],
  };
  if (structuredContent !== undefined) {
    res.structuredContent = structuredContent;
  }
  return res;
}

export const MODEL_TOOL_DEFS = [
  {
    name: 'open_baidu_netdisk_settings',
    title: '百度网盘设置与管理',
    description:
      '打开百度网盘可视化设置与文件管理界面，支持一键 OAuth 授权、保存 Access Token、配置上传分片与云端 SSE 桥接、测试连接及浏览网盘文件。',
    inputSchema: {
      type: 'object',
      properties: {
        tab: {
          type: 'string',
          enum: ['settings', 'browser', 'tools'],
          description: '可选初始打开的标签页：settings（设置）、browser（网盘浏览）、tools（工具诊断）',
        },
      },
    },
    _meta: {
      ui: { resourceUri: SETTINGS_APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: '百度网盘设置' },
          { type: 'global', title: '百度网盘' },
        ],
      },
    },
  },
  {
    name: 'user_info',
    description: '获取已鉴权百度网盘用户的基本信息（昵称、头像、会员类型、uk）。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'get_quota',
    description: '获取当前百度网盘空间容量信息（总空间、已用空间、剩余免费空间、到期状态）。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'file_list',
    description: '获取百度网盘指定目录下的文件列表（不限文件类型）。',
    inputSchema: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: '以 / 开头的网盘目录绝对路径，默认 "/"', default: '/' },
        page: { type: 'number', description: '页码（从 1 开始；不传则返回全量列表）' },
        num: { type: 'number', description: '每页条数，默认 100', default: 100 },
      },
    },
  },
  {
    name: 'file_doc_list',
    description: '获取百度网盘指定目录下的文档列表。',
    inputSchema: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: '以 / 开头的目录绝对路径，默认 "/"', default: '/' },
        page: { type: 'number', description: '页码，从 1 开始', default: 1 },
        num: { type: 'number', description: '每页条数，默认 100', default: 100 },
      },
    },
  },
  {
    name: 'file_image_list',
    description: '获取百度网盘指定目录下的图片列表。',
    inputSchema: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: '以 / 开头的目录绝对路径，默认 "/"', default: '/' },
        page: { type: 'number', description: '页码，从 1 开始', default: 1 },
        num: { type: 'number', description: '每页条数，默认 100', default: 100 },
      },
    },
  },
  {
    name: 'file_video_list',
    description: '获取百度网盘指定目录下的视频列表。',
    inputSchema: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: '以 / 开头的目录绝对路径，默认 "/"', default: '/' },
        page: { type: 'number', description: '页码，从 1 开始', default: 1 },
        num: { type: 'number', description: '每页条数，默认 100', default: 100 },
      },
    },
  },
  {
    name: 'file_meta',
    description: '通过文件 ID（fsid）列表批量查询网盘文件详细信息（最多 10 个）。',
    inputSchema: {
      type: 'object',
      properties: {
        fsids: {
          type: 'array',
          items: { type: 'number' },
          description: '文件 fs_id 数字列表，最多 10 个',
        },
      },
      required: ['fsids'],
    },
  },
  {
    name: 'file_keyword_search',
    description: '按文件名关键字搜索百度网盘指定目录下的文件。',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: '文件名搜索关键字' },
        dir: { type: 'string', description: '搜索起始目录，默认 "/"', default: '/' },
        page: { type: 'number', description: '页码，从 1 开始', default: 1 },
        num: { type: 'number', description: '每页条数，默认 50', default: 50 },
      },
      required: ['key'],
    },
  },
  {
    name: 'make_dir',
    description: '在百度网盘中创建新文件夹。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '要创建的目录绝对路径，以 / 开头' },
        rtype: {
          type: 'number',
          description: '冲突策略：0 不重命名，1 冲突重命名（默认），2 块不同重命名，3 覆盖',
          default: 1,
        },
      },
      required: ['path'],
    },
  },
  {
    name: 'file_copy',
    description: '复制百度网盘文件或目录。',
    inputSchema: {
      type: 'object',
      properties: {
        filelist: {
          description: '操作列表：[{"path":"/src.txt","dest":"/target","newname":"src.txt"}]',
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'object' } }],
        },
        async: { type: 'number', description: '0 同步，1 自适应（默认），2 异步', default: 1 },
        ondup: { type: 'string', description: 'fail | newcopy | overwrite | skip', default: 'newcopy' },
      },
      required: ['filelist'],
    },
  },
  {
    name: 'file_move',
    description: '移动百度网盘文件或目录。',
    inputSchema: {
      type: 'object',
      properties: {
        filelist: {
          description: '操作列表：[{"path":"/src.txt","dest":"/target","newname":"src.txt"}]',
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'object' } }],
        },
        async: { type: 'number', description: '0 同步，1 自适应（默认），2 异步', default: 1 },
        ondup: { type: 'string', description: 'fail | newcopy | overwrite | skip', default: 'fail' },
      },
      required: ['filelist'],
    },
  },
  {
    name: 'file_rename',
    description: '重命名百度网盘文件或目录。',
    inputSchema: {
      type: 'object',
      properties: {
        filelist: {
          description: '操作列表：[{"path":"/old.txt","newname":"new.txt"}]',
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'object' } }],
        },
        async: { type: 'number', description: '0 同步，1 自适应（默认），2 异步', default: 1 },
        ondup: { type: 'string', description: 'fail | newcopy | overwrite | skip', default: 'newcopy' },
      },
      required: ['filelist'],
    },
  },
  {
    name: 'file_del',
    description: '删除百度网盘指定文件或目录（调用前务必先向用户确认路径）。',
    inputSchema: {
      type: 'object',
      properties: {
        filelist: {
          description: '待删除文件绝对路径数组，例如 ["/来自：mcp_server/test.txt"]',
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
        },
        async: { type: 'number', description: '0 同步，1 自适应（默认），2 异步', default: 1 },
      },
      required: ['filelist'],
    },
  },
  {
    name: 'upload_file',
    description:
      '将本地文件上传到百度网盘（支持 4MB+ 自动分片、MD5 校验与指数退避重试）。如不指定 remote_path，默认上传到设置中的默认目录（/来自：mcp_server）。',
    inputSchema: {
      type: 'object',
      properties: {
        local_file_path: { type: 'string', description: '本地文件绝对路径' },
        remote_path: {
          type: 'string',
          description: '可选，网盘存储路径（以 / 开头；若以 / 结尾则作为目录并保留原文件名）',
        },
      },
      required: ['local_file_path'],
    },
  },
  {
    name: 'smart_pull_to_workspace',
    description:
      '智能拉取百度网盘文件或目录到本地工作目录（按文件体积自动分流）：小于等于阈值的小文件通过 OpenAPI 流式直拉；超过阈值的大文件自动云端归集到临时队列目录并生成待搬运任务，交由桌面客户端下载后配合 sync_staged_downloads 搬运。',
    inputSchema: {
      type: 'object',
      properties: {
        remote_paths: {
          type: 'array',
          items: { type: 'string' },
          description: '网盘文件或目录绝对路径数组（可混合传入多个分散文件或目录）',
        },
        local_dir: { type: 'string', description: '本地工作目录绝对路径' },
        recursive: { type: 'boolean', description: '目录是否递归展开，默认 true', default: true },
        max_direct_mb: { type: 'number', description: '可选，覆盖单文件直拉体积上限（MB）' },
        conflict_strategy: {
          type: 'string',
          enum: ['skip', 'overwrite', 'rename'],
          description: '可选，覆盖本地重名策略（默认沿用设置）',
        },
      },
      required: ['remote_paths', 'local_dir'],
    },
  },
  {
    name: 'sync_staged_downloads',
    description:
      '检测百度网盘桌面客户端下载目录中的已完成大文件（自动跳过 .baiduyun.p.downloading 等未完成临时文件并校验大小），按配置搬运到对应工作目录。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: '可选，指定任务 ID；不传则扫描全部待完成任务' },
        wait_seconds: { type: 'number', description: '可选，短时轮询等待秒数（0~60，默认 0）', default: 0 },
      },
    },
  },
];

export const APP_ONLY_TOOL_DEFS = [
  {
    name: 'app_get_state',
    description: '获取可视化设置界面所需的脱敏配置与工具状态。',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_save_settings',
    description: '保存百度网盘插件设置（含 Access Token、上传分片与云端 SSE 桥接配置）。',
    inputSchema: {
      type: 'object',
      properties: {
        accessToken: { type: 'string' },
        defaultRemoteDir: { type: 'string' },
        chunkSizeMB: { type: 'number' },
        maxRetries: { type: 'number' },
        rtype: { type: 'number' },
        enableSseBridge: { type: 'boolean' },
        sseEndpoint: { type: 'string' },
        oauthClientId: { type: 'string' },
        directDownloadMaxMb: { type: 'number' },
        localConflictStrategy: { type: 'string', enum: ['skip', 'overwrite', 'rename'] },
        clientDownloadDir: { type: 'string' },
        cloudQueueRoot: { type: 'string' },
        clientMoveMode: { type: 'string', enum: ['move', 'copy'] },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_clear_token',
    description: '清除已保存的 Access Token。',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_test_connection',
    description: '测试当前 Token 的百度网盘 OpenAPI 用户/容量接口及官方云端 SSE 连通性。',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_browse_files',
    description: '在可视化界面中浏览目录、搜索文件或新建文件夹。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'search', 'mkdir'], default: 'list' },
        dir: { type: 'string', default: '/' },
        key: { type: 'string' },
        path: { type: 'string' },
        page: { type: 'number', default: 1 },
        num: { type: 'number', default: 100 },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_smart_pull',
    description: '在可视化界面中触发智能拉取到工作目录。',
    inputSchema: {
      type: 'object',
      properties: {
        remote_paths: { type: 'array', items: { type: 'string' } },
        local_dir: { type: 'string' },
        recursive: { type: 'boolean', default: true },
      },
      required: ['remote_paths', 'local_dir'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_sync_staged_downloads',
    description: '在可视化界面中触发检查并搬运已完成的大文件下载任务。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_remove_pull_task',
    description: '移除一条大文件搬运任务记录。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
      },
      required: ['task_id'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
];

export function createBaiduNetdiskServer({
  codex = process.argv.includes('--codex'),
  dataDir = resolveDataDir(),
  apiClient = new BaiduNetdiskClient(),
} = {}) {
  const settingsStore = new SettingsStore(dataDir, {
    antigravityDir: codex ? desktopDataDir() : undefined,
  });
  const taskStore = new PullTaskStore(dataDir);
  const pullManager = new PullManager({ settingsStore, apiClient, taskStore });
  const sseBridge = new SseBridgeManager(settingsStore);

  const server = new Server(
    { name: 'baidu-netdisk', version: '1.2.0' },
    { capabilities: { tools: {}, resources: {} } }
  );

  const cloudToolNames = new Set(CLOUD_TOOL_DEFS.map((t) => t.name));

  function supportsApp() {
    if (!codex) return true;
    const ui = server.getClientCapabilities()?.extensions?.['io.modelcontextprotocol/ui'];
    return Boolean(ui?.mimeTypes?.includes(SETTINGS_APP_MIME));
  }

  function textSettings() {
    const { hasToken, tokenSource, settingsFilePath, oauthAuthorizeUrl, enableSseBridge } =
      settingsStore.getPublicSettings();
    const status = hasToken ? `已配置授权，来源为 ${tokenSource}。可调用 get_quota 验证。` : '尚未授权。';
    const help = `可在 Antigravity 重新授权，或通过 ${oauthAuthorizeUrl} 授权后，在本机 ${settingsFilePath} 的 accessToken 字段保存凭证。请勿把凭证或回调地址发到对话中。`;
    return okResult(status + help, { hasToken, tokenSource, settingsFilePath, enableSseBridge });
  }

  function buildAppStatePayload(extra = {}) {
    return {
      officialSseOnly: codex,
      settings: settingsStore.getPublicSettings(),
      pullTasks: taskStore.listTasks(),
      localTools: MODEL_TOOL_DEFS.filter((t) => t.name !== 'open_baidu_netdisk_settings').map((t) => ({
        name: t.name,
        description: t.description,
      })),
      cloudTools: CLOUD_TOOL_DEFS.map((t) => ({
        name: t.name,
        description: t.description,
        enabled: settingsStore.settings.enableSseBridge,
      })),
      ...extra,
    };
  }

  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({ resourceTemplates: [] }));
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [
      {
        uri: SETTINGS_APP_URI,
        name: '百度网盘可视化设置与管理界面',
        description: '配置 Access Token、上传分片策略、SSE 桥接并可视化浏览网盘文件。',
        mimeType: SETTINGS_APP_MIME,
        _meta: { ui: { prefersBorder: false } },
      },
    ],
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    if (request.params.uri !== SETTINGS_APP_URI) {
      throw new Error(`未知资源 URI: ${request.params.uri}`);
    }
    return {
      contents: [
        {
          uri: SETTINGS_APP_URI,
          mimeType: SETTINGS_APP_MIME,
          text: loadSettingsAppHtml(),
          _meta: { ui: { prefersBorder: false } },
        },
      ],
    };
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    if (codex) settingsStore.load();
    const cloudDefs = settingsStore.settings.enableSseBridge ? CLOUD_TOOL_DEFS : [];
    const ui = supportsApp();
    const modelDefs = MODEL_TOOL_DEFS.map((tool) => {
      if (!codex || tool.name !== 'open_baidu_netdisk_settings') return tool;
      const { _meta, ...base } = tool;
      if (ui) return { ...base, _meta: { ui: _meta.ui } };
      return { ...base, description: '查看百度网盘授权状态、配置文件位置和本机授权步骤。' };
    });
    return {
      tools: [...modelDefs, ...cloudDefs, ...(ui ? APP_ONLY_TOOL_DEFS : [])],
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const args = request.params.arguments || {};

    try {
      if (codex) settingsStore.load();
      if (!supportsApp()) {
        if (name === 'open_baidu_netdisk_settings') return textSettings();
        if (name.startsWith('app_')) return errResult('此工具仅供 MCP App 使用。');
      }
      if (name === 'open_baidu_netdisk_settings') {
        const publicSettings = settingsStore.getPublicSettings();
        const statusSummary = publicSettings.hasToken
          ? `已配置 Access Token（来源：${publicSettings.tokenSource}）`
          : '尚未配置 Access Token，请在右侧/全页可视化界面中点击「发起百度授权」获取并保存。';
        return okResult(
          `已打开百度网盘可视化设置界面。${statusSummary}`,
          buildAppStatePayload({ initialTab: args.tab || 'settings' })
        );
      }

      if (name === 'app_get_state') {
        const state = buildAppStatePayload();
        return okResult('已读取百度网盘插件状态', state);
      }

      if (name === 'app_save_settings') {
        const patch = { ...args };
        if (codex && patch.sseEndpoint && patch.sseEndpoint !== DEFAULT_SSE_ENDPOINT) {
          return errResult('Codex 仅允许使用百度网盘官方 SSE 端点');
        }
        if (typeof patch.accessToken === 'string' && !patch.accessToken.trim()) {
          delete patch.accessToken;
        }
        const saved = settingsStore.save(patch);
        await sseBridge.close();
        return okResult('设置已保存并热生效', buildAppStatePayload({ settings: saved }));
      }

      if (name === 'app_clear_token') {
        const saved = settingsStore.clearToken();
        await sseBridge.close();
        return okResult('已清除保存的 Access Token', buildAppStatePayload({ settings: saved }));
      }

      if (name === 'app_test_connection') {
        const token = settingsStore.getEffectiveToken();
        if (!token) {
          return errResult('未配置 Access Token，无法测试连接', {
            ok: false,
            error: '未配置 Access Token',
          });
        }
        const [uinfo, quota] = await Promise.all([
          apiClient.userInfo(token),
          apiClient.getQuota(token),
        ]);
        let sseStatus = { ok: false, skipped: true, reason: '未开启 SSE 桥接' };
        if (settingsStore.settings.enableSseBridge) {
          sseStatus = await sseBridge.testConnection();
        }
        const payload = { ok: true, user: uinfo, quota, sse: sseStatus };
        return okResult(`连接成功：${uinfo.baidu_name || uinfo.netdisk_name || uinfo.uk}`, payload);
      }

      if (name === 'app_browse_files') {
        const token = settingsStore.getEffectiveToken();
        const action = args.action || 'list';
        if (action === 'search') {
          const data = await apiClient.fileKeywordSearch(token, {
            dir: args.dir || '/',
            key: args.key || '',
            page: args.page || 1,
            num: args.num || 100,
          });
          return okResult(`搜索完成，共 ${data.list?.length || 0} 项`, data);
        }
        if (action === 'mkdir') {
          const data = await apiClient.makeDir(token, { path: args.path, rtype: 1 });
          return okResult(`目录创建成功：${data.path || args.path}`, data);
        }
        const data = await apiClient.fileList(token, {
          dir: args.dir || '/',
          page: args.page || 1,
          num: args.num || 100,
        });
        return okResult(`已加载目录 ${args.dir || '/'}`, data);
      }

      if (name === 'app_smart_pull') {
        const result = await pullManager.smartPullToWorkspace({
          remotePaths: args.remote_paths,
          localDir: args.local_dir,
          recursive: args.recursive !== false,
        });
        return okResult(
          `拉取完成：直拉成功 ${result.small_files.succeeded.length}、跳过 ${result.small_files.skipped.length}、失败 ${result.small_files.failed.length}；大文件归集 ${result.summary.large_files_count} 个。`,
          buildAppStatePayload({ pullResult: result })
        );
      }

      if (name === 'app_sync_staged_downloads') {
        const syncResult = await pullManager.syncStagedDownloads({
          taskId: args.task_id,
          waitSeconds: 0,
        });
        return okResult(
          `同步搬运完成：搬运 ${syncResult.moved.length}、跳过 ${syncResult.skipped.length}、下载中 ${syncResult.downloading.length}、未找到 ${syncResult.missing.length}。`,
          buildAppStatePayload({ syncResult })
        );
      }

      if (name === 'app_remove_pull_task') {
        taskStore.removeTask(args.task_id);
        return okResult('已移除任务记录', buildAppStatePayload());
      }

      // 官方云端 SSE 桥接工具
      if (cloudToolNames.has(name)) {
        return await sseBridge.callRemoteTool(name, args);
      }

      // 本地 OpenAPI 工具
      const token = settingsStore.getEffectiveToken();
      switch (name) {
        case 'user_info': {
          const data = await apiClient.userInfo(token);
          return okResult(JSON.stringify(data, null, 2), data);
        }
        case 'get_quota': {
          const data = await apiClient.getQuota(token);
          return okResult(JSON.stringify(data, null, 2), data);
        }
        case 'file_list': {
          const data = await apiClient.fileList(token, args);
          return okResult(JSON.stringify(data, null, 2), data);
        }
        case 'file_doc_list': {
          const data = await apiClient.fileCategoryList(token, 'doclist', args);
          return okResult(JSON.stringify(data, null, 2), data);
        }
        case 'file_image_list': {
          const data = await apiClient.fileCategoryList(token, 'imagelist', args);
          return okResult(JSON.stringify(data, null, 2), data);
        }
        case 'file_video_list': {
          const data = await apiClient.fileCategoryList(token, 'videolist', args);
          return okResult(JSON.stringify(data, null, 2), data);
        }
        case 'file_meta': {
          const data = await apiClient.fileMeta(token, args.fsids);
          return okResult(JSON.stringify(data, null, 2), data);
        }
        case 'file_keyword_search': {
          const data = await apiClient.fileKeywordSearch(token, args);
          return okResult(JSON.stringify(data, null, 2), data);
        }
        case 'make_dir': {
          const data = await apiClient.makeDir(token, args);
          return okResult(JSON.stringify(data, null, 2), data);
        }
        case 'file_copy': {
          const data = await apiClient.fileManager(token, 'copy', args);
          return okResult(JSON.stringify(data, null, 2), data);
        }
        case 'file_move': {
          const data = await apiClient.fileManager(token, 'move', args);
          return okResult(JSON.stringify(data, null, 2), data);
        }
        case 'file_rename': {
          const data = await apiClient.fileManager(token, 'rename', args);
          return okResult(JSON.stringify(data, null, 2), data);
        }
        case 'file_del': {
          const data = await apiClient.fileManager(token, 'delete', args);
          return okResult(JSON.stringify(data, null, 2), data);
        }
        case 'upload_file': {
          const data = await apiClient.uploadFile(token, {
            localFilePath: args.local_file_path,
            remotePath: args.remote_path,
            defaultRemoteDir: settingsStore.settings.defaultRemoteDir,
            chunkSizeMB: settingsStore.settings.chunkSizeMB,
            maxRetries: settingsStore.settings.maxRetries,
            rtype: settingsStore.settings.rtype,
          });
          if (data.status === 'error') {
            return errResult(data.message, data);
          }
          return okResult(JSON.stringify(data, null, 2), data);
        }
        case 'smart_pull_to_workspace': {
          const result = await pullManager.smartPullToWorkspace({
            remotePaths: args.remote_paths,
            localDir: args.local_dir,
            recursive: args.recursive !== false,
            maxDirectMb: args.max_direct_mb,
            conflictStrategy: args.conflict_strategy,
          });
          return okResult(JSON.stringify(result, null, 2), result);
        }
        case 'sync_staged_downloads': {
          const result = await pullManager.syncStagedDownloads({
            taskId: args.task_id,
            waitSeconds: args.wait_seconds || 0,
          });
          return okResult(JSON.stringify(result, null, 2), result);
        }
        default:
          return errResult(`未知工具: ${name}`);
      }
    } catch (err) {
      const message = err?.message || String(err);
      const token = settingsStore.getEffectiveToken();
      return errResult(redactCredentials(message, token));
    }
  });

  return {
    server,
    settingsStore,
    sseBridge,
    async start() {
      const transport = new StdioServerTransport();
      await server.connect(transport);

      const shutdown = async () => {
        await sseBridge.close();
        try {
          await server.close();
        } catch {
          // 忽略关闭异常
        }
        process.exit(0);
      };

      process.stdin.on('close', shutdown);
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    },
  };
}

const isEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntry) {
  const instance = createBaiduNetdiskServer();
  instance.start().catch((err) => {
    console.error('[baidu-netdisk] MCP server failed to start:', err);
    process.exit(1);
  });
}
