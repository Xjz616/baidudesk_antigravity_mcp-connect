import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { DEFAULT_SSE_ENDPOINT, redactCredentials } from './settings.mjs';

export const CLOUD_TOOL_DEFS = [
  {
    name: 'file_semantics_search',
    description: '【官方云端 SSE】网盘文件语义检索，支持自然语言描述搜索网盘中的文件内容、摘要与图片等。',
    inputSchema: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: '指定搜索目录路径，默认 "/"', default: '/' },
        query: { type: 'string', description: '自然语言检索描述' },
      },
      required: ['query'],
    },
  },
  {
    name: 'file_upload_by_url',
    description: '【官方云端 SSE】通过可下载的 HTTP/HTTPS 链接离线上传文件到百度网盘。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '可下载的文件 URL' },
        dir: { type: 'string', description: '网盘保存目录，默认 "/来自：mcp_server"' },
        filename: { type: 'string', description: '保存到网盘的文件名（可选）' },
      },
      required: ['url'],
    },
  },
  {
    name: 'file_upload_by_text',
    description: '【官方云端 SSE】将文本内容直接保存并上传为百度网盘文件（不超过 2 万字）。',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: '要保存的文本内容' },
        dir: { type: 'string', description: '网盘保存目录，默认 "/来自：mcp_server"' },
        filename: { type: 'string', description: '保存到网盘的文件名（可选）' },
      },
      required: ['content'],
    },
  },
  {
    name: 'file_sharelink_set',
    description: '【官方云端 SSE】为指定网盘文件创建分享链接与提取码。',
    inputSchema: {
      type: 'object',
      properties: {
        fsid_list: {
          type: 'string',
          description: '分享文件 ID 的严格 JSON 字符串数组，例如 \'["111","222"]\'',
        },
        period: { type: 'number', description: '有效期（天），默认 7', default: 7 },
        pwd: { type: 'string', description: '4 位提取码（数字或小写字母）', pattern: '^[a-z0-9]{4}$' },
      },
      required: ['fsid_list', 'pwd'],
    },
  },
];

export class SseBridgeManager {
  constructor(settingsStore) {
    this.settingsStore = settingsStore;
    this.client = null;
    this.transport = null;
    this.activeUrl = '';
    this.connectingPromise = null;
  }

  #buildTargetUrl() {
    const token = this.settingsStore.getEffectiveToken();
    const endpoint = String(this.settingsStore.settings.sseEndpoint || '').trim();
    if (!this.settingsStore.settings.enableSseBridge) {
      throw new Error('已在可视化设置中关闭官方云端 SSE 桥接功能');
    }
    if (!token) {
      throw new Error('未配置百度网盘 Access Token，请先在可视化设置中保存 Token');
    }
    if (!endpoint) {
      throw new Error('未配置 SSE 端点地址');
    }
    if (this.settingsStore.antigravityDir && endpoint !== DEFAULT_SSE_ENDPOINT) {
      throw new Error('Codex 仅允许使用百度网盘官方 SSE 端点');
    }
    const sep = endpoint.includes('?') ? '&' : '?';
    return `${endpoint}${sep}access_token=${encodeURIComponent(token)}`;
  }

  async ensureConnected(timeoutMs = 15000) {
    const targetUrl = this.#buildTargetUrl();
    if (this.client && this.activeUrl === targetUrl) {
      return this.client;
    }
    if (this.connectingPromise) {
      return this.connectingPromise;
    }
    this.connectingPromise = (async () => {
      await this.close();
      const transport = new SSEClientTransport(new URL(targetUrl));
      const client = new Client(
        { name: 'baidu-netdisk-sse-bridge', version: '1.0.0' },
        { capabilities: {} }
      );
      const timer = setTimeout(() => {
        transport.close().catch(() => {});
      }, timeoutMs);
      try {
        await client.connect(transport);
        this.client = client;
        this.transport = transport;
        this.activeUrl = targetUrl;
        return client;
      } catch (err) {
        await transport.close().catch(() => {});
        throw err;
      } finally {
        clearTimeout(timer);
      }
    })();

    try {
      return await this.connectingPromise;
    } finally {
      this.connectingPromise = null;
    }
  }

  async listRemoteTools() {
    const client = await this.ensureConnected();
    const res = await client.listTools();
    return res?.tools || [];
  }

  async callRemoteTool(name, args = {}) {
    const client = await this.ensureConnected();
    if (name === 'file_upload_by_text') {
      // 先协商名称，避免写操作失败后换名称重试，导致重复上传。
      const { tools } = await client.listTools();
      if (tools.some((tool) => tool.name === 'file_upload_by_content')) {
        name = 'file_upload_by_content';
      }
    }
    if (name === 'file_sharelink_set') {
      if (typeof args.pwd !== 'string' || !/^[a-z0-9]{4}$/.test(args.pwd)) {
        throw new Error('分享链接需要 4 位提取码，仅限数字或小写字母');
      }
      args = { period: 7, ...args };
    }
    return client.callTool({ name, arguments: args });
  }

  async testConnection() {
    try {
      const tools = await this.listRemoteTools();
      return {
        ok: true,
        toolCount: tools.length,
        tools: tools.map((t) => t.name),
      };
    } catch (err) {
      return {
        ok: false,
        error: redactCredentials(err?.message || err, this.settingsStore.getEffectiveToken()),
      };
    }
  }

  async close() {
    this.activeUrl = '';
    if (this.transport) {
      try {
        await this.transport.close();
      } catch {
        // 忽略关闭异常
      }
      this.transport = null;
    }
    if (this.client) {
      try {
        await this.client.close();
      } catch {
        // 忽略关闭异常
      }
      this.client = null;
    }
  }
}
