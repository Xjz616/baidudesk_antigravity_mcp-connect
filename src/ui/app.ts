import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

type ToolItem = { name: string; description: string; enabled?: boolean };
type PublicSettings = {
  hasToken: boolean;
  tokenMasked: string;
  tokenSource: 'settings' | 'env' | 'none';
  defaultRemoteDir: string;
  chunkSizeMB: number;
  maxRetries: number;
  rtype: number;
  enableSseBridge: boolean;
  sseEndpoint: string;
  oauthClientId: string;
  oauthAuthorizeUrl: string;
  updatedAt: string;
  dataDir: string;
  settingsFilePath: string;
};

type AppStatePayload = {
  initialTab?: string;
  settings: PublicSettings;
  localTools?: ToolItem[];
  cloudTools?: ToolItem[];
};

const app = new App({ name: 'Baidu Netdisk', version: '1.0.0' }, {});

let currentState: AppStatePayload | null = null;
let currentDir = '/';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

function showToast(msg: string) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  window.setTimeout(() => el.classList.remove('show'), 2600);
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** idx).toFixed(idx === 0 ? 0 : 2)} ${units[idx]}`;
}

function formatTime(ts?: number): string {
  if (!ts) return '-';
  const d = new Date(ts * 1000);
  return d.toLocaleString('zh-CN', { hour12: false });
}

function switchTab(tabName: string) {
  document.querySelectorAll<HTMLButtonElement>('.tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });
  document.querySelectorAll<HTMLElement>('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `tab-${tabName}`);
  });
  if (tabName === 'browser' && currentState?.settings.hasToken) {
    loadFileList(currentDir);
  }
}

function renderState(state: AppStatePayload) {
  currentState = state;
  const s = state.settings;

  const badge = $('status-badge');
  if (s.hasToken) {
    badge.className = 'badge ok';
    badge.textContent = `已授权 (${s.tokenMasked})`;
  } else {
    badge.className = 'badge warn';
    badge.textContent = '未配置 Token';
  }

  $('token-status').textContent = s.hasToken
    ? `${s.tokenMasked}（来源：${s.tokenSource === 'settings' ? '可视化设置' : '环境变量'}）`
    : '未配置';

  ($('input-remote-dir') as HTMLInputElement).value = s.defaultRemoteDir || '/来自：mcp_server';
  ($('select-chunk-size') as HTMLSelectElement).value = String(s.chunkSizeMB || 4);
  ($('select-retries') as HTMLSelectElement).value = String(s.maxRetries || 3);
  ($('select-rtype') as HTMLSelectElement).value = String(s.rtype ?? 3);
  ($('check-sse') as HTMLInputElement).checked = Boolean(s.enableSseBridge);
  ($('input-sse-url') as HTMLInputElement).value = s.sseEndpoint || 'https://mcp-pan.baidu.com/sse';

  $('diag-datadir').textContent = s.dataDir || '-';
  $('diag-settings-path').textContent = s.settingsFilePath || '-';

  const tbody = $('tools-tbody');
  tbody.innerHTML = '';
  const allRows: Array<{ name: string; source: string; desc: string }> = [
    ...(state.localTools || []).map((t) => ({ name: t.name, source: '本地 OpenAPI', desc: t.description })),
    ...(state.cloudTools || []).map((t) => ({
      name: t.name,
      source: t.enabled ? '云端 SSE' : '云端 SSE（已关闭）',
      desc: t.description,
    })),
  ];
  for (const row of allRows) {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td class="mono">${escapeHtml(row.name)}</td><td>${escapeHtml(row.source)}</td><td>${escapeHtml(row.desc)}</td>`;
    tbody.appendChild(tr);
  }

  if (state.initialTab) {
    switchTab(state.initialTab);
  }
}

function escapeHtml(text: string): string {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function callAppTool(name: string, args: Record<string, unknown> = {}) {
  const res = await app.callServerTool({ name, arguments: args });
  return res as { isError?: boolean; content?: Array<{ text?: string }>; structuredContent?: any };
}

async function refreshState() {
  try {
    const res = await callAppTool('app_get_state', {});
    if (res.structuredContent) {
      renderState(res.structuredContent as AppStatePayload);
    }
  } catch (err: any) {
    showToast(`读取状态失败：${err?.message || err}`);
  }
}

async function saveSettings() {
  const btn = $('btn-save') as HTMLButtonElement;
  btn.disabled = true;
  try {
    const tokenInput = ($('input-token') as HTMLInputElement).value.trim();
    const payload: Record<string, unknown> = {
      defaultRemoteDir: ($('input-remote-dir') as HTMLInputElement).value.trim(),
      chunkSizeMB: Number(($('select-chunk-size') as HTMLSelectElement).value),
      maxRetries: Number(($('select-retries') as HTMLSelectElement).value),
      rtype: Number(($('select-rtype') as HTMLSelectElement).value),
      enableSseBridge: ($('check-sse') as HTMLInputElement).checked,
      sseEndpoint: ($('input-sse-url') as HTMLInputElement).value.trim(),
    };
    if (tokenInput) {
      payload.accessToken = tokenInput;
    }
    const res = await callAppTool('app_save_settings', payload);
    if (res.isError) {
      showToast(res.content?.[0]?.text || '保存失败');
      return;
    }
    ($('input-token') as HTMLInputElement).value = '';
    if (res.structuredContent) {
      renderState(res.structuredContent as AppStatePayload);
    }
    showToast('设置已保存并生效');
  } catch (err: any) {
    showToast(`保存异常：${err?.message || err}`);
  } finally {
    btn.disabled = false;
  }
}

async function testConnection() {
  const btn = $('btn-test-conn') as HTMLButtonElement;
  btn.disabled = true;
  $('account-summary').textContent = '正在连接百度网盘并校验凭证…';
  try {
    const res = await callAppTool('app_test_connection', {});
    const data = res.structuredContent;
    if (res.isError || !data?.ok) {
      $('quota-box').style.display = 'none';
      $('account-summary').textContent = res.content?.[0]?.text || data?.error || '连接失败';
      showToast('连接测试失败');
      return;
    }
    const user = data.user || {};
    const quota = data.quota || {};
    const sse = data.sse || {};
    const total = Number(quota.total || 0);
    const used = Number(quota.used || 0);
    const pct = total > 0 ? Math.min(100, Math.round((used / total) * 100)) : 0;

    $('quota-box').style.display = 'block';
    $('quota-user').textContent = `${user.baidu_name || user.netdisk_name || '百度网盘用户'} (VIP ${user.vip_type ?? 0})`;
    $('quota-text').textContent = `${formatBytes(used)} / ${formatBytes(total)} (${pct}%)`;
    ($('quota-bar') as HTMLElement).style.width = `${pct}%`;
    $('account-summary').textContent = sse.skipped
      ? 'OpenAPI 连接正常（云端 SSE 桥接已关闭）。'
      : sse.ok
        ? `OpenAPI 与官方云端 SSE 均连接正常（云端可用工具 ${sse.toolCount} 个）。`
        : `OpenAPI 连接正常；云端 SSE 连接异常：${sse.error}`;
    showToast('连接测试成功');
  } catch (err: any) {
    $('account-summary').textContent = `测试失败：${err?.message || err}`;
  } finally {
    btn.disabled = false;
  }
}

async function loadFileList(dir: string) {
  currentDir = dir || '/';
  $('current-dir').textContent = currentDir;
  const tbody = $('file-tbody');
  tbody.innerHTML = '<tr><td colspan="3" class="hint">正在加载…</td></tr>';
  try {
    const res = await callAppTool('app_browse_files', { action: 'list', dir: currentDir });
    if (res.isError) {
      tbody.innerHTML = `<tr><td colspan="3" class="hint">${escapeHtml(res.content?.[0]?.text || '加载失败')}</td></tr>`;
      return;
    }
    renderFileRows(res.structuredContent?.list || []);
  } catch (err: any) {
    tbody.innerHTML = `<tr><td colspan="3" class="hint">${escapeHtml(err?.message || String(err))}</td></tr>`;
  }
}

function renderFileRows(list: any[]) {
  const tbody = $('file-tbody');
  if (!Array.isArray(list) || list.length === 0) {
    tbody.innerHTML = '<tr><td colspan="3" class="hint">当前目录为空</td></tr>';
    return;
  }
  tbody.innerHTML = '';
  for (const item of list) {
    const tr = document.createElement('tr');
    const isDir = Number(item.isdir) === 1;
    const nameCell = document.createElement('td');
    if (isDir) {
      const btn = document.createElement('button');
      btn.className = 'link-btn';
      btn.textContent = `📁 ${item.server_filename || item.filename || item.path}`;
      btn.onclick = () => loadFileList(item.path);
      nameCell.appendChild(btn);
    } else {
      nameCell.textContent = `📄 ${item.server_filename || item.filename || item.path}`;
    }
    const sizeCell = document.createElement('td');
    sizeCell.textContent = isDir ? '-' : formatBytes(Number(item.size || 0));
    const timeCell = document.createElement('td');
    timeCell.textContent = formatTime(item.server_mtime || item.local_mtime);
    tr.append(nameCell, sizeCell, timeCell);
    tbody.appendChild(tr);
  }
}

// 绑定事件
document.querySelectorAll<HTMLButtonElement>('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    if (btn.dataset.tab) switchTab(btn.dataset.tab);
  });
});

$('btn-oauth').addEventListener('click', () => {
  const url =
    currentState?.settings.oauthAuthorizeUrl ||
    'https://openapi.baidu.com/oauth/2.0/authorize?response_type=token&client_id=QHOuRXiepJBMjtk0esLhrPoNlQyYd0mF&redirect_uri=oob&scope=basic,netdisk';
  app.openLink({ url });
});

$('btn-auth-manage').addEventListener('click', () => {
  app.openLink({ url: 'https://passport.baidu.com/v6/appAuthority' });
});

$('btn-toggle-token').addEventListener('click', () => {
  const inp = $('input-token') as HTMLInputElement;
  const isPwd = inp.type === 'password';
  inp.type = isPwd ? 'text' : 'password';
  $('btn-toggle-token').textContent = isPwd ? '隐藏' : '显示';
});

$('btn-clear-token').addEventListener('click', async () => {
  const res = await callAppTool('app_clear_token', {});
  if (res.structuredContent) renderState(res.structuredContent as AppStatePayload);
  $('quota-box').style.display = 'none';
  showToast('已清除保存的 Token');
});

$('btn-save').addEventListener('click', saveSettings);
$('btn-test-conn').addEventListener('click', testConnection);

$('btn-refresh-files').addEventListener('click', () => loadFileList(currentDir));
$('btn-up-dir').addEventListener('click', () => {
  if (currentDir === '/') return;
  const parts = currentDir.split('/').filter(Boolean);
  parts.pop();
  loadFileList(parts.length ? `/${parts.join('/')}` : '/');
});

$('btn-search').addEventListener('click', async () => {
  const key = ($('input-search') as HTMLInputElement).value.trim();
  if (!key) {
    loadFileList(currentDir);
    return;
  }
  const tbody = $('file-tbody');
  tbody.innerHTML = '<tr><td colspan="3" class="hint">正在搜索…</td></tr>';
  const res = await callAppTool('app_browse_files', { action: 'search', dir: currentDir, key });
  if (res.isError) {
    tbody.innerHTML = `<tr><td colspan="3" class="hint">${escapeHtml(res.content?.[0]?.text || '搜索失败')}</td></tr>`;
    return;
  }
  renderFileRows(res.structuredContent?.list || []);
});

$('btn-mkdir').addEventListener('click', async () => {
  const folder = window.prompt(`在 ${currentDir} 下新建文件夹，请输入名称：`);
  if (!folder || !folder.trim()) return;
  const target = currentDir === '/' ? `/${folder.trim()}` : `${currentDir}/${folder.trim()}`;
  const res = await callAppTool('app_browse_files', { action: 'mkdir', path: target });
  if (res.isError) {
    showToast(res.content?.[0]?.text || '创建失败');
    return;
  }
  showToast('文件夹创建成功');
  loadFileList(currentDir);
});

// 必须在 connect() 前注册处理函数
app.ontoolinput = () => {};
app.ontoolresult = (result) => {
  if (result?.structuredContent && (result.structuredContent as any).settings) {
    renderState(result.structuredContent as AppStatePayload);
  }
};
app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init() {
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  await refreshState();
}

init().catch((err) => {
  showToast(`初始化失败：${err?.message || err}`);
});
