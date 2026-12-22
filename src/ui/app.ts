import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

type ToolItem = { name: string; description: string; enabled?: boolean };
type PublicSettings = {
  hasToken: boolean;
  tokenMasked: string;
  tokenSource: 'settings' | 'env' | 'antigravity' | 'none';
  defaultRemoteDir: string;
  chunkSizeMB: number;
  maxRetries: number;
  rtype: number;
  enableSseBridge: boolean;
  sseEndpoint: string;
  oauthClientId: string;
  oauthAuthorizeUrl: string;
  directDownloadMaxMb: number;
  localConflictStrategy: 'skip' | 'overwrite' | 'rename';
  clientDownloadDir: string;
  cloudQueueRoot: string;
  clientMoveMode: 'move' | 'copy';
  updatedAt: string;
  dataDir: string;
  settingsFilePath: string;
};

type PullTaskItem = {
  task_id: string;
  status: 'pending' | 'partial' | 'completed';
  created_at: string;
  local_dir: string;
  cloud_queue_dir: string;
  cloud_web_url: string;
  items: Array<{ filename: string; status: string; expected_size: number }>;
};

type AppStatePayload = {
  officialSseOnly?: boolean;
  initialTab?: string;
  settings: PublicSettings;
  pullTasks?: PullTaskItem[];
  localTools?: ToolItem[];
  cloudTools?: ToolItem[];
};

const app = new App({ name: 'Baidu Netdisk', version: '1.2.0' }, {});

let currentState: AppStatePayload | null = null;
let currentDir = '/';
const selectedPaths = new Set<string>();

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
    badge.textContent = '已配置授权';
  } else {
    badge.className = 'badge warn';
    badge.textContent = '未配置 Token';
  }

  const sources = { settings: '本地设置', env: '环境变量', antigravity: 'Antigravity（只读）', none: '' };
  ($('btn-clear-token') as HTMLButtonElement).disabled = s.tokenSource !== 'settings';
  $('token-status').textContent = s.hasToken
    ? `${s.tokenMasked}（来源：${sources[s.tokenSource]}）`
    : '未配置';

  ($('input-remote-dir') as HTMLInputElement).value = s.defaultRemoteDir || '/来自：mcp_server';
  ($('select-chunk-size') as HTMLSelectElement).value = String(s.chunkSizeMB || 4);
  ($('select-retries') as HTMLSelectElement).value = String(s.maxRetries || 3);
  ($('select-rtype') as HTMLSelectElement).value = String(s.rtype ?? 3);
  ($('check-sse') as HTMLInputElement).checked = Boolean(s.enableSseBridge);
  ($('input-sse-url') as HTMLInputElement).value = s.sseEndpoint || 'https://mcp-pan.baidu.com/sse';
  ($('input-sse-url') as HTMLInputElement).readOnly = Boolean(state.officialSseOnly);
  ($('input-direct-max-mb') as HTMLInputElement).value = String(s.directDownloadMaxMb ?? 50);
  ($('select-local-conflict') as HTMLSelectElement).value = s.localConflictStrategy || 'skip';
  ($('input-client-download-dir') as HTMLInputElement).value = s.clientDownloadDir || '';
  ($('input-cloud-queue-root') as HTMLInputElement).value = s.cloudQueueRoot || '/_antigravity_download_queue';
  ($('select-client-move-mode') as HTMLSelectElement).value = s.clientMoveMode || 'move';

  $('diag-datadir').textContent = s.dataDir || '-';
  $('diag-settings-path').textContent = s.settingsFilePath || '-';

  renderPullTasks(state.pullTasks || []);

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
      directDownloadMaxMb: Number(($('input-direct-max-mb') as HTMLInputElement).value || 50),
      localConflictStrategy: ($('select-local-conflict') as HTMLSelectElement).value,
      clientDownloadDir: ($('input-client-download-dir') as HTMLInputElement).value.trim(),
      cloudQueueRoot: ($('input-cloud-queue-root') as HTMLInputElement).value.trim(),
      clientMoveMode: ($('select-client-move-mode') as HTMLSelectElement).value,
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
  selectedPaths.clear();
  updateSelectedCount();
  ($('check-select-all') as HTMLInputElement).checked = false;
  const tbody = $('file-tbody');
  tbody.innerHTML = '<tr><td colspan="5" class="hint">正在加载…</td></tr>';
  try {
    const res = await callAppTool('app_browse_files', { action: 'list', dir: currentDir });
    if (res.isError) {
      tbody.innerHTML = `<tr><td colspan="5" class="hint">${escapeHtml(res.content?.[0]?.text || '加载失败')}</td></tr>`;
      return;
    }
    renderFileRows(res.structuredContent?.list || []);
  } catch (err: any) {
    tbody.innerHTML = `<tr><td colspan="5" class="hint">${escapeHtml(err?.message || String(err))}</td></tr>`;
  }
}

function updateSelectedCount() {
  $('selected-count').textContent = String(selectedPaths.size);
}

function renderPullTasks(tasks: PullTaskItem[]) {
  const container = $('pull-tasks-list');
  if (!Array.isArray(tasks) || tasks.length === 0) {
    container.className = 'hint';
    container.textContent = '暂无大文件待搬运任务。';
    return;
  }
  container.className = '';
  container.innerHTML = '';
  for (const task of tasks) {
    const items = task.items || [];
    const doneCount = items.filter((i) => i.status === 'moved' || i.status === 'skipped').length;
    const badgeClass =
      task.status === 'completed' ? 'ok' : task.status === 'partial' ? 'warn' : 'warn';
    const statusText =
      task.status === 'completed' ? '已完成' : task.status === 'partial' ? '部分搬运' : '待下载/搬运';

    const card = document.createElement('div');
    card.className = 'task-item';

    const head = document.createElement('div');
    head.className = 'task-head';
    head.innerHTML = `<span class="mono">${escapeHtml(task.task_id)}</span><span class="badge ${badgeClass}">${statusText} (${doneCount}/${items.length})</span>`;

    const meta = document.createElement('div');
    meta.className = 'hint';
    meta.innerHTML = `目标工作目录：<span class="mono">${escapeHtml(task.local_dir)}</span><br/>云端归集目录：<span class="mono">${escapeHtml(task.cloud_queue_dir)}</span>`;

    const actions = document.createElement('div');
    actions.className = 'row';

    const btnOpen = document.createElement('button');
    btnOpen.className = 'btn btn-xs';
    btnOpen.textContent = '打开云端归集目录';
    btnOpen.onclick = () => app.openLink({ url: task.cloud_web_url });

    const btnSync = document.createElement('button');
    btnSync.className = 'btn btn-xs primary';
    btnSync.textContent = '检查并搬运';
    btnSync.disabled = task.status === 'completed';
    btnSync.onclick = () => syncStagedDownloads(task.task_id);

    const btnRemove = document.createElement('button');
    btnRemove.className = 'btn btn-xs danger';
    btnRemove.textContent = '移除记录';
    btnRemove.onclick = async () => {
      const res = await callAppTool('app_remove_pull_task', { task_id: task.task_id });
      if (res.structuredContent) renderState(res.structuredContent as AppStatePayload);
      showToast('已移除任务记录');
    };

    actions.append(btnOpen, btnSync, btnRemove);
    card.append(head, meta, actions);
    container.appendChild(card);
  }
}

async function runSmartPull(remotePaths: string[]) {
  if (!remotePaths.length) {
    showToast('请先勾选或选择要拉取的文件或目录');
    return;
  }
  const localDir = ($('input-workspace-dir') as HTMLInputElement).value.trim();
  if (!localDir) {
    showToast('请先填写目标本地工作目录路径');
    ($('input-workspace-dir') as HTMLInputElement).focus();
    return;
  }
  const banner = $('pull-result-banner');
  banner.style.display = 'flex';
  banner.innerHTML = '<span class="hint">正在执行智能分流与拉取，请稍候…</span>';
  try {
    const res = await callAppTool('app_smart_pull', {
      remote_paths: remotePaths,
      local_dir: localDir,
      recursive: true,
    });
    if (res.isError) {
      banner.innerHTML = `<span style="color:var(--danger);">${escapeHtml(res.content?.[0]?.text || '拉取失败')}</span>`;
      return;
    }
    const payload = res.structuredContent;
    if (payload?.settings) {
      renderState(payload as AppStatePayload);
    }
    const pr = payload?.pullResult;
    if (pr) {
      const sf = pr.small_files || {};
      const lines = [
        `<strong>拉取结果</strong>：共匹配 ${pr.summary?.total_matched ?? 0} 个文件（直拉阈值 ${pr.summary?.threshold_mb ?? 50} MB）。`,
        `小文件直拉：成功 ${sf.succeeded?.length ?? 0} 个，跳过 ${sf.skipped?.length ?? 0} 个，失败 ${sf.failed?.length ?? 0} 个。`,
      ];
      if (pr.large_files_task) {
        lines.push(
          `大文件已归集到 <span class="mono">${escapeHtml(pr.large_files_task.cloud_queue_dir)}</span>（共 ${pr.summary?.large_files_count ?? 0} 个），请用网盘桌面端下载后点击下方「检查并搬运」。`
        );
      }
      banner.innerHTML = lines.map((l) => `<div>${l}</div>`).join('');
      if (pr.large_files_task?.cloud_web_url) {
        const openBtn = document.createElement('button');
        openBtn.className = 'btn btn-xs primary';
        openBtn.style.alignSelf = 'flex-start';
        openBtn.textContent = '打开云端归集目录';
        openBtn.onclick = () => app.openLink({ url: pr.large_files_task.cloud_web_url });
        banner.appendChild(openBtn);
      }
    }
    showToast('智能拉取执行完成');
  } catch (err: any) {
    banner.innerHTML = `<span style="color:var(--danger);">拉取异常：${escapeHtml(err?.message || err)}</span>`;
  }
}

async function syncStagedDownloads(taskId?: string) {
  try {
    const args: Record<string, unknown> = {};
    if (taskId) args.task_id = taskId;
    const res = await callAppTool('app_sync_staged_downloads', args);
    if (res.isError) {
      showToast(res.content?.[0]?.text || '同步搬运失败');
      return;
    }
    if (res.structuredContent?.settings) {
      renderState(res.structuredContent as AppStatePayload);
    }
    const sr = res.structuredContent?.syncResult;
    if (sr) {
      showToast(
        `搬运 ${sr.moved?.length ?? 0}，跳过 ${sr.skipped?.length ?? 0}，下载中 ${sr.downloading?.length ?? 0}，缺失 ${sr.missing?.length ?? 0}`
      );
    } else {
      showToast(res.content?.[0]?.text || '检查完成');
    }
  } catch (err: any) {
    showToast(`搬运异常：${err?.message || err}`);
  }
}

function renderFileRows(list: any[]) {
  const tbody = $('file-tbody');
  if (!Array.isArray(list) || list.length === 0) {
    tbody.innerHTML = '<tr><td colspan="5" class="hint">当前目录为空</td></tr>';
    return;
  }
  tbody.innerHTML = '';
  for (const item of list) {
    const tr = document.createElement('tr');
    const isDir = Number(item.isdir) === 1;
    const itemPath = String(item.path || '');

    const chkCell = document.createElement('td');
    chkCell.className = 'chk-col';
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.dataset.path = itemPath;
    chk.checked = selectedPaths.has(itemPath);
    chk.onchange = () => {
      if (chk.checked) selectedPaths.add(itemPath);
      else selectedPaths.delete(itemPath);
      updateSelectedCount();
    };
    chkCell.appendChild(chk);

    const nameCell = document.createElement('td');
    if (isDir) {
      const btn = document.createElement('button');
      btn.className = 'link-btn';
      btn.textContent = `📁 ${item.server_filename || item.filename || itemPath}`;
      btn.onclick = () => loadFileList(itemPath);
      nameCell.appendChild(btn);
    } else {
      nameCell.textContent = `📄 ${item.server_filename || item.filename || itemPath}`;
    }

    const sizeCell = document.createElement('td');
    sizeCell.textContent = isDir ? '-' : formatBytes(Number(item.size || 0));

    const timeCell = document.createElement('td');
    timeCell.textContent = formatTime(item.server_mtime || item.local_mtime);

    const actionCell = document.createElement('td');
    const actRow = document.createElement('div');
    actRow.className = 'row';
    const btnPull = document.createElement('button');
    btnPull.className = 'btn btn-xs';
    btnPull.textContent = '拉取';
    btnPull.onclick = () => runSmartPull([itemPath]);

    const btnCopy = document.createElement('button');
    btnCopy.className = 'btn btn-xs';
    btnCopy.textContent = '复制路径';
    btnCopy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(itemPath);
        showToast(`已复制路径：${itemPath}`);
      } catch {
        showToast(itemPath);
      }
    };
    actRow.append(btnPull, btnCopy);
    actionCell.appendChild(actRow);

    tr.append(chkCell, nameCell, sizeCell, timeCell, actionCell);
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
  const url = currentState?.settings.oauthAuthorizeUrl;
  if (!url) return showToast('正在读取授权配置，请稍后重试');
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
  tbody.innerHTML = '<tr><td colspan="5" class="hint">正在搜索…</td></tr>';
  const res = await callAppTool('app_browse_files', { action: 'search', dir: currentDir, key });
  if (res.isError) {
    tbody.innerHTML = `<tr><td colspan="5" class="hint">${escapeHtml(res.content?.[0]?.text || '搜索失败')}</td></tr>`;
    return;
  }
  renderFileRows(res.structuredContent?.list || []);
});

$('check-select-all').addEventListener('change', (ev) => {
  const checked = (ev.target as HTMLInputElement).checked;
  const tbody = $('file-tbody');
  tbody.querySelectorAll<HTMLInputElement>('input[type="checkbox"][data-path]').forEach((box) => {
    box.checked = checked;
    const p = box.dataset.path || '';
    if (p) {
      if (checked) selectedPaths.add(p);
      else selectedPaths.delete(p);
    }
  });
  updateSelectedCount();
});

$('btn-smart-pull-selected').addEventListener('click', () => {
  runSmartPull([...selectedPaths]);
});

$('btn-sync-all-tasks').addEventListener('click', () => {
  syncStagedDownloads();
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
