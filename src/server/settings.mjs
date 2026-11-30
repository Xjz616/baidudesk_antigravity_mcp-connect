import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_OAUTH_CLIENT_ID = 'QHOuRXiepJBMjtk0esLhrPoNlQyYd0mF';
export const DEFAULT_SSE_ENDPOINT = 'https://mcp-pan.baidu.com/sse';
export const DEFAULT_REMOTE_DIR = '/来自：mcp_server';
export const DEFAULT_CLOUD_QUEUE_ROOT = '/_antigravity_download_queue';

export const DEFAULT_SETTINGS = {
  accessToken: '',
  defaultRemoteDir: DEFAULT_REMOTE_DIR,
  chunkSizeMB: 4,
  maxRetries: 3,
  rtype: 3,
  enableSseBridge: true,
  sseEndpoint: DEFAULT_SSE_ENDPOINT,
  oauthClientId: DEFAULT_OAUTH_CLIENT_ID,
  directDownloadMaxMb: 50,
  localConflictStrategy: 'skip',
  clientDownloadDir: '',
  cloudQueueRoot: DEFAULT_CLOUD_QUEUE_ROOT,
  clientMoveMode: 'move',
  updatedAt: '',
};

/**
 * 解析持久化数据目录：
 * 优先级：--data-dir 参数 > PLUGIN_DATA 环境变量 > ~/.gemini/config/plugin-data/baidu-netdisk
 */
export function resolveDataDir(argv = process.argv, env = process.env) {
  let cliDir = '';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--data-dir=')) {
      cliDir = arg.slice('--data-dir='.length).trim();
      break;
    }
    if (arg === '--data-dir' && i + 1 < argv.length) {
      cliDir = String(argv[i + 1] || '').trim();
      break;
    }
  }
  if (cliDir && !cliDir.includes('${')) {
    return path.resolve(cliDir);
  }
  const envDir = String(env.PLUGIN_DATA || '').trim();
  if (envDir && !envDir.includes('${')) {
    return path.resolve(envDir);
  }
  return path.join(os.homedir(), '.gemini', 'config', 'plugin-data', 'baidu-netdisk');
}

/**
 * 规范化百度网盘目录路径：确保以 / 开头，合并多余斜杠，非根目录去除末尾 /
 */
export function normalizeRemoteDir(raw) {
  let dir = String(raw || '').trim();
  if (!dir) return DEFAULT_REMOTE_DIR;
  dir = dir.replace(/\\/g, '/').replace(/\/+/g, '/');
  if (!dir.startsWith('/')) dir = `/${dir}`;
  if (dir.length > 1 && dir.endsWith('/')) dir = dir.slice(0, -1);
  return dir;
}

/**
 * 脱敏展示 Access Token，避免任何日志或响应泄露明文凭证
 */
export function maskToken(token) {
  const clean = String(token || '').trim();
  if (!clean) return '';
  if (clean.length <= 8) return '****';
  return `${clean.slice(0, 4)}****${clean.slice(-4)}`;
}

function clampInt(val, min, max, fallback) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

export class SettingsStore {
  constructor(dataDir = resolveDataDir()) {
    this.dataDir = path.resolve(dataDir);
    this.filePath = path.join(this.dataDir, 'settings.json');
    this.settings = { ...DEFAULT_SETTINGS };
    this.load();
  }

  load() {
    try {
      if (!fs.existsSync(this.filePath)) {
        this.settings = { ...DEFAULT_SETTINGS };
        return this.settings;
      }
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      this.settings = this.#sanitize(parsed, { ...DEFAULT_SETTINGS });
    } catch {
      this.settings = { ...DEFAULT_SETTINGS };
    }
    return this.settings;
  }

  #sanitize(patch, base) {
    const next = { ...base };
    if (typeof patch.accessToken === 'string') {
      next.accessToken = patch.accessToken.trim();
    }
    if (typeof patch.defaultRemoteDir === 'string') {
      next.defaultRemoteDir = normalizeRemoteDir(patch.defaultRemoteDir);
    }
    if (patch.chunkSizeMB !== undefined) {
      next.chunkSizeMB = clampInt(patch.chunkSizeMB, 4, 32, base.chunkSizeMB);
    }
    if (patch.maxRetries !== undefined) {
      next.maxRetries = clampInt(patch.maxRetries, 1, 5, base.maxRetries);
    }
    if (patch.rtype !== undefined) {
      const r = Number(patch.rtype);
      if ([0, 1, 2, 3].includes(r)) next.rtype = r;
    }
    if (typeof patch.enableSseBridge === 'boolean') {
      next.enableSseBridge = patch.enableSseBridge;
    }
    if (typeof patch.sseEndpoint === 'string' && patch.sseEndpoint.trim()) {
      next.sseEndpoint = patch.sseEndpoint.trim();
    }
    if (typeof patch.oauthClientId === 'string' && patch.oauthClientId.trim()) {
      next.oauthClientId = patch.oauthClientId.trim();
    }
    if (patch.directDownloadMaxMb !== undefined) {
      next.directDownloadMaxMb = clampInt(patch.directDownloadMaxMb, 1, 2048, base.directDownloadMaxMb);
    }
    if (typeof patch.localConflictStrategy === 'string') {
      const s = patch.localConflictStrategy.trim().toLowerCase();
      if (['skip', 'overwrite', 'rename'].includes(s)) {
        next.localConflictStrategy = s;
      }
    }
    if (typeof patch.clientDownloadDir === 'string') {
      next.clientDownloadDir = patch.clientDownloadDir.trim().replace(/^["']|["']$/g, '');
    }
    if (typeof patch.cloudQueueRoot === 'string') {
      const normalized = normalizeRemoteDir(patch.cloudQueueRoot);
      next.cloudQueueRoot = normalized && normalized !== '/' ? normalized : DEFAULT_CLOUD_QUEUE_ROOT;
    }
    if (typeof patch.clientMoveMode === 'string') {
      const m = patch.clientMoveMode.trim().toLowerCase();
      if (['move', 'copy'].includes(m)) {
        next.clientMoveMode = m;
      }
    }
    if (typeof patch.updatedAt === 'string') {
      next.updatedAt = patch.updatedAt;
    }
    return next;
  }

  save(patch = {}) {
    const next = this.#sanitize(patch, this.settings);
    next.updatedAt = new Date().toISOString();
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmpPath = path.join(this.dataDir, `settings.json.tmp.${process.pid}.${Date.now()}`);
    fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.filePath);
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(this.filePath, 0o600);
      } catch {
        // 忽略权限设置异常
      }
    }
    this.settings = next;
    return this.getPublicSettings();
  }

  clearToken() {
    return this.save({ accessToken: '' });
  }

  getEffectiveToken(env = process.env) {
    const saved = String(this.settings.accessToken || '').trim();
    if (saved) return saved;
    return String(env.BAIDU_NETDISK_ACCESS_TOKEN || '').trim();
  }

  getTokenSource(env = process.env) {
    if (String(this.settings.accessToken || '').trim()) return 'settings';
    if (String(env.BAIDU_NETDISK_ACCESS_TOKEN || '').trim()) return 'env';
    return 'none';
  }

  getOAuthAuthorizeUrl() {
    const clientId = encodeURIComponent(this.settings.oauthClientId || DEFAULT_OAUTH_CLIENT_ID);
    return `https://openapi.baidu.com/oauth/2.0/authorize?response_type=token&client_id=${clientId}&redirect_uri=oob&scope=basic,netdisk`;
  }

  getPublicSettings(env = process.env) {
    const effective = this.getEffectiveToken(env);
    return {
      hasToken: Boolean(effective),
      tokenMasked: maskToken(effective),
      tokenSource: this.getTokenSource(env),
      defaultRemoteDir: this.settings.defaultRemoteDir,
      chunkSizeMB: this.settings.chunkSizeMB,
      maxRetries: this.settings.maxRetries,
      rtype: this.settings.rtype,
      enableSseBridge: this.settings.enableSseBridge,
      sseEndpoint: this.settings.sseEndpoint,
      oauthClientId: this.settings.oauthClientId,
      oauthAuthorizeUrl: this.getOAuthAuthorizeUrl(),
      directDownloadMaxMb: this.settings.directDownloadMaxMb,
      localConflictStrategy: this.settings.localConflictStrategy,
      clientDownloadDir: this.settings.clientDownloadDir,
      cloudQueueRoot: this.settings.cloudQueueRoot,
      clientMoveMode: this.settings.clientMoveMode,
      updatedAt: this.settings.updatedAt,
      dataDir: this.dataDir,
      settingsFilePath: this.filePath,
    };
  }
}
