import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BaiduApiError } from './baidu-api.mjs';
import { DEFAULT_CLOUD_QUEUE_ROOT, normalizeRemoteDir, redactCredentials } from './settings.mjs';

const INCOMPLETE_SUFFIXES = [
  '.baiduyun.p.downloading',
  '.downloading',
  '.tmp',
  '.part',
  '.crdownload',
];

export class PathTraversalError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PathTraversalError';
  }
}

export function isIncompleteDownloadName(filename) {
  const lower = String(filename || '').trim().toLowerCase();
  return INCOMPLETE_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

export function buildBaiduWebUrl(cloudDir) {
  const norm = normalizeRemoteDir(cloudDir || '/');
  return `https://pan.baidu.com/disk/main#/index?category=all&path=${encodeURIComponent(norm)}`;
}

/**
 * 校验并解析本地安全目标路径，严格阻止路径穿越写入工作目录外
 */
export function resolveSafeLocalPath(baseDir, relativeSubPath) {
  if (!baseDir || !String(baseDir).trim()) {
    throw new PathTraversalError('本地工作目录不能为空');
  }
  const resolvedBase = path.resolve(String(baseDir).trim());
  const raw = String(relativeSubPath || '').trim();
  if (!raw) {
    throw new PathTraversalError('相对路径不能为空');
  }
  if (/[\x00-\x1f]/.test(raw)) {
    throw new PathTraversalError(`路径包含非法控制字符: ${raw}`);
  }
  if (raw.startsWith('/') || raw.startsWith('\\') || /^[a-zA-Z]:/.test(raw)) {
    throw new PathTraversalError(`禁止绝对路径或盘符路径: ${raw}`);
  }

  const segments = raw.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0) {
    throw new PathTraversalError(`无效相对路径: ${raw}`);
  }
  for (const seg of segments) {
    if (seg === '..' || seg === '.') {
      throw new PathTraversalError(`检测到路径穿越片段 "${seg}": ${raw}`);
    }
    if (/^[a-zA-Z]:/.test(seg)) {
      throw new PathTraversalError(`检测到非法盘符片段 "${seg}": ${raw}`);
    }
  }

  const targetPath = path.resolve(resolvedBase, ...segments);
  const rel = path.relative(resolvedBase, targetPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new PathTraversalError(`目标路径越界工作目录: ${raw}`);
  }
  return targetPath;
}

/**
 * 根据重名策略决定目标写入路径
 */
export function resolveConflictTargetPath(targetPath, strategy = 'skip') {
  if (!fs.existsSync(targetPath)) {
    return { action: 'write', finalPath: targetPath };
  }
  const mode = String(strategy || 'skip').toLowerCase();
  if (mode === 'skip') {
    return { action: 'skip', finalPath: targetPath };
  }
  if (mode === 'overwrite') {
    return { action: 'write', finalPath: targetPath };
  }
  if (mode === 'rename') {
    const dir = path.dirname(targetPath);
    const ext = path.extname(targetPath);
    const stem = path.basename(targetPath, ext);
    for (let i = 1; i <= 9999; i++) {
      const candidate = path.join(dir, `${stem} (${i})${ext}`);
      if (!fs.existsSync(candidate)) {
        return { action: 'write', finalPath: candidate };
      }
    }
    throw new Error(`无法为重名文件生成可用文件名: ${targetPath}`);
  }
  return { action: 'skip', finalPath: targetPath };
}

export class PullTaskStore {
  constructor(dataDir) {
    this.dataDir = path.resolve(dataDir);
    this.filePath = path.join(this.dataDir, 'pull-tasks.json');
    this.tasks = [];
    this.load();
  }

  load() {
    try {
      if (!fs.existsSync(this.filePath)) {
        this.tasks = [];
        return this.tasks;
      }
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      this.tasks = Array.isArray(parsed?.tasks) ? parsed.tasks : [];
    } catch {
      this.tasks = [];
    }
    return this.tasks;
  }

  #persist() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmpPath = path.join(this.dataDir, `pull-tasks.json.tmp.${process.pid}.${Date.now()}`);
    fs.writeFileSync(tmpPath, JSON.stringify({ tasks: this.tasks }, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.filePath);
  }

  listTasks({ onlyPending = false } = {}) {
    this.load();
    if (!onlyPending) return [...this.tasks];
    return this.tasks.filter((t) => t.status !== 'completed');
  }

  getTask(taskId) {
    this.load();
    return this.tasks.find((t) => t.task_id === taskId) || null;
  }

  upsertTask(task) {
    this.load();
    const idx = this.tasks.findIndex((t) => t.task_id === task.task_id);
    if (idx >= 0) {
      this.tasks[idx] = task;
    } else {
      this.tasks.unshift(task);
    }
    this.#persist();
    return task;
  }

  removeTask(taskId) {
    this.load();
    const before = this.tasks.length;
    this.tasks = this.tasks.filter((t) => t.task_id !== taskId);
    if (this.tasks.length !== before) {
      this.#persist();
      return true;
    }
    return false;
  }
}

function makeTaskId() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(
    d.getMinutes()
  )}${pad(d.getSeconds())}`;
  const hex = crypto.randomBytes(2).toString('hex');
  return `task_${stamp}_${hex}`;
}

function hasCompanionIncompleteFile(candidatePath) {
  return INCOMPLETE_SUFFIXES.some((suffix) => fs.existsSync(`${candidatePath}${suffix}`));
}

function findIncompleteSibling(dirPath, filename) {
  if (!fs.existsSync(dirPath)) return null;
  const lowerTarget = String(filename || '').toLowerCase();
  for (const suffix of INCOMPLETE_SUFFIXES) {
    if (fs.existsSync(path.join(dirPath, `${filename}${suffix}`))) {
      return path.join(dirPath, `${filename}${suffix}`);
    }
  }
  try {
    const entries = fs.readdirSync(dirPath);
    for (const entry of entries) {
      const lower = entry.toLowerCase();
      if (lower.startsWith(lowerTarget) && isIncompleteDownloadName(lower)) {
        return path.join(dirPath, entry);
      }
    }
  } catch {
    // 忽略目录读取错误
  }
  return null;
}

function moveOrCopyFile(srcPath, destPath, mode = 'move') {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  if (mode === 'copy') {
    fs.copyFileSync(srcPath, destPath);
    return;
  }
  try {
    fs.renameSync(srcPath, destPath);
  } catch (err) {
    if (err?.code === 'EXDEV') {
      const srcStat = fs.statSync(srcPath);
      fs.copyFileSync(srcPath, destPath);
      const destStat = fs.statSync(destPath);
      if (destStat.size !== srcStat.size) {
        throw new Error(`跨盘搬运校验失败，文件大小不一致: ${destPath}`);
      }
      fs.unlinkSync(srcPath);
    } else {
      throw err;
    }
  }
}

export class PullManager {
  constructor({
    settingsStore,
    apiClient,
    taskStore,
    sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
  }) {
    this.settingsStore = settingsStore;
    this.apiClient = apiClient;
    this.taskStore = taskStore;
    this.sleep = sleepImpl;
  }

  async #ensureCloudDir(token, remoteDir) {
    const norm = normalizeRemoteDir(remoteDir);
    if (!norm || norm === '/') return;
    const parts = norm.split('/').filter(Boolean);
    let acc = '';
    for (const seg of parts) {
      acc += `/${seg}`;
      try {
        await this.apiClient.makeDir(token, { path: acc, rtype: 0 });
      } catch (err) {
        if (err instanceof BaiduApiError && err.errno === -8) {
          continue;
        }
        throw err;
      }
    }
  }

  async #walkRemoteDir(token, dirPath, relPrefix, recursive, outFiles) {
    const entries = await this.apiClient.listAllInDir(token, dirPath);
    for (const item of entries) {
      const name = item.server_filename || path.posix.basename(item.path || '');
      const itemRel = relPrefix ? `${relPrefix}/${name}` : name;
      if (Number(item.isdir) === 1) {
        if (recursive) {
          await this.#walkRemoteDir(token, item.path, itemRel, true, outFiles);
        }
      } else {
        outFiles.push({
          fs_id: Number(item.fs_id),
          remote_path: item.path,
          filename: name,
          size: Number(item.size || 0),
          relative_path: itemRel,
        });
      }
    }
  }

  async expandRemoteTargets(token, remotePaths, { recursive = true } = {}) {
    const expanded = [];
    const notFound = [];
    const seenPaths = new Set();

    for (const raw of remotePaths) {
      const target = normalizeRemoteDir(raw);
      if (target === '/') {
        await this.#walkRemoteDir(token, '/', '', recursive, expanded);
        continue;
      }

      const parentDir = path.posix.dirname(target) || '/';
      const baseName = path.posix.basename(target);
      const siblings = await this.apiClient.listAllInDir(token, parentDir);
      const match = siblings.find(
        (item) => normalizeRemoteDir(item.path) === target || item.server_filename === baseName
      );

      if (!match) {
        notFound.push(target);
        continue;
      }

      if (Number(match.isdir) === 1) {
        const dirName = match.server_filename || baseName;
        await this.#walkRemoteDir(token, match.path, dirName, recursive, expanded);
      } else {
        const name = match.server_filename || baseName;
        if (!seenPaths.has(match.path)) {
          seenPaths.add(match.path);
          expanded.push({
            fs_id: Number(match.fs_id),
            remote_path: match.path,
            filename: name,
            size: Number(match.size || 0),
            relative_path: name,
          });
        }
      }
    }

    // 去重（按 remote_path）
    const unique = [];
    const uniqSet = new Set();
    for (const f of expanded) {
      if (!uniqSet.has(f.remote_path)) {
        uniqSet.add(f.remote_path);
        unique.push(f);
      }
    }
    return { files: unique, notFound };
  }

  async smartPullToWorkspace({
    remotePaths,
    localDir,
    recursive = true,
    maxDirectMb,
    conflictStrategy,
  } = {}) {
    if (!Array.isArray(remotePaths) || remotePaths.length === 0) {
      throw new Error('remote_paths 必须是非空字符串数组');
    }
    if (!localDir || !String(localDir).trim()) {
      throw new Error('local_dir 不能为空');
    }

    const token = this.settingsStore.getEffectiveToken();
    if (!token) {
      throw new BaiduApiError('未配置百度网盘 Access Token，请先在可视化设置中完成授权。', -6);
    }

    const resolvedLocalDir = path.resolve(String(localDir).trim());
    const thresholdMb =
      maxDirectMb !== undefined && Number.isFinite(Number(maxDirectMb))
        ? Math.max(1, Number(maxDirectMb))
        : this.settingsStore.settings.directDownloadMaxMb;
    const thresholdBytes = thresholdMb * 1024 * 1024;
    const strategy = conflictStrategy || this.settingsStore.settings.localConflictStrategy || 'skip';

    const { files, notFound } = await this.expandRemoteTargets(token, remotePaths, { recursive });

    const smallFiles = files.filter((f) => f.size <= thresholdBytes);
    const largeFiles = files.filter((f) => f.size > thresholdBytes);

    // 1. 小文件直拉
    const smallResult = {
      total: smallFiles.length,
      succeeded: [],
      skipped: [],
      failed: [],
    };

    if (smallFiles.length > 0) {
      const dlinkMap = new Map();
      for (let i = 0; i < smallFiles.length; i += 10) {
        const batch = smallFiles.slice(i, i + 10);
        const fsids = batch.map((f) => f.fs_id).filter((id) => Number.isFinite(id) && id > 0);
        if (fsids.length === 0) continue;
        const metaRes = await this.apiClient.fileMeta(token, fsids);
        for (const m of metaRes?.list || []) {
          if (m.fs_id && m.dlink) {
            dlinkMap.set(Number(m.fs_id), m.dlink);
          }
        }
      }

      for (const file of smallFiles) {
        try {
          const safeTarget = resolveSafeLocalPath(resolvedLocalDir, file.relative_path);
          const { action, finalPath } = resolveConflictTargetPath(safeTarget, strategy);
          if (action === 'skip') {
            smallResult.skipped.push({
              remote_path: file.remote_path,
              local_path: finalPath,
              size: file.size,
              reason: '本地已存在同名文件（策略：skip）',
            });
            continue;
          }
          const dlink = dlinkMap.get(file.fs_id);
          if (!dlink) {
            smallResult.failed.push({
              remote_path: file.remote_path,
              error: '未能获取到文件直链 dlink',
            });
            continue;
          }
          const dl = await this.apiClient.downloadFileByDlink(token, {
            dlink,
            destPath: finalPath,
            maxRetries: this.settingsStore.settings.maxRetries,
          });
          smallResult.succeeded.push({
            remote_path: file.remote_path,
            local_path: finalPath,
            size: dl.bytesWritten,
          });
        } catch (err) {
          smallResult.failed.push({
            remote_path: file.remote_path,
              error: redactCredentials(err?.message || err, token),
          });
        }
      }
    }

    // 2. 大文件云端归集并持久化待搬运任务
    let largeTask = null;
    if (largeFiles.length > 0) {
      const queueRoot = this.settingsStore.settings.cloudQueueRoot || DEFAULT_CLOUD_QUEUE_ROOT;
      const taskId = makeTaskId();
      const cloudQueueDir = `${normalizeRemoteDir(queueRoot)}/${taskId}`;

      await this.#ensureCloudDir(token, cloudQueueDir);

      // 分配归集相对路径（避免不同来源文件在同一归集目录碰撞）
      const usedStagedRel = new Set();
      const stagedItems = [];
      const subDirsNeeded = new Set();

      for (let idx = 0; idx < largeFiles.length; idx++) {
        const f = largeFiles[idx];
        let stagedRel = f.relative_path;
        if (usedStagedRel.has(stagedRel)) {
          stagedRel = `dup_${idx + 1}/${f.relative_path}`;
        }
        usedStagedRel.add(stagedRel);

        const stagedParentRel = path.posix.dirname(stagedRel);
        if (stagedParentRel && stagedParentRel !== '.') {
          subDirsNeeded.add(`${cloudQueueDir}/${stagedParentRel}`);
        }

        const stagedFilename = path.posix.basename(stagedRel);
        const destDir =
          stagedParentRel && stagedParentRel !== '.'
            ? `${cloudQueueDir}/${stagedParentRel}`
            : cloudQueueDir;

        stagedItems.push({
          fs_id: f.fs_id,
          remote_path: f.remote_path,
          filename: f.filename,
          expected_size: f.size,
          relative_path: f.relative_path,
          staged_relative_path: stagedRel,
          staged_filename: stagedFilename,
          staged_cloud_path: `${destDir}/${stagedFilename}`,
          dest_cloud_dir: destDir,
          status: 'pending',
          local_target_path: '',
        });
      }

      // 按目录深度创建云端归集子目录
      const sortedDirs = [...subDirsNeeded].sort((a, b) => a.length - b.length);
      for (const dir of sortedDirs) {
        await this.#ensureCloudDir(token, dir);
      }

      // 分批云端秒复制
      const copyOps = stagedItems.map((item) => ({
        path: item.remote_path,
        dest: item.dest_cloud_dir,
        newname: item.staged_filename,
      }));
      for (let i = 0; i < copyOps.length; i += 50) {
        await this.apiClient.fileManager(token, 'copy', {
          filelist: copyOps.slice(i, i + 50),
          async: 1,
          ondup: 'newcopy',
        });
      }

      const cloudWebUrl = buildBaiduWebUrl(cloudQueueDir);
      largeTask = {
        task_id: taskId,
        status: 'pending',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        local_dir: resolvedLocalDir,
        conflict_strategy: strategy,
        cloud_queue_root: normalizeRemoteDir(queueRoot),
        cloud_queue_dir: cloudQueueDir,
        cloud_web_url: cloudWebUrl,
        items: stagedItems,
      };
      this.taskStore.upsertTask(largeTask);
    }

    const clientDownloadDir = this.settingsStore.settings.clientDownloadDir || '';
    const clientConfigured = Boolean(clientDownloadDir && fs.existsSync(clientDownloadDir));

    const nextSteps = [];
    if (largeTask) {
      nextSteps.push(`1. 请使用百度网盘桌面客户端下载云端归集目录：${largeTask.cloud_queue_dir}`);
      nextSteps.push(`   网页端直达链接：${largeTask.cloud_web_url}`);
      if (!clientConfigured) {
        nextSteps.push('2. 尚未配置有效的「网盘桌面端本地下载目录 (clientDownloadDir)」，请先在可视化设置页填写并保存。');
      } else {
        nextSteps.push(`2. 下载完成后（本地目录：${clientDownloadDir}），调用 sync_staged_downloads 工具即可自动校验并搬运到工作目录。`);
      }
    }

    return {
      summary: {
        threshold_mb: thresholdMb,
        total_matched: files.length,
        small_files_count: smallFiles.length,
        large_files_count: largeFiles.length,
        not_found_count: notFound.length,
      },
      small_files: smallResult,
      large_files_task: largeTask,
      not_found: notFound,
      client_download_dir_configured: clientConfigured,
      client_download_dir: clientDownloadDir,
      next_steps: nextSteps,
    };
  }

  #findCandidateFilesForItem(clientDownloadDir, task, item) {
    const queueRootBase = path.posix.basename(task.cloud_queue_root || DEFAULT_CLOUD_QUEUE_ROOT);
    const relSegments = String(item.staged_relative_path || item.filename)
      .split('/')
      .filter(Boolean);

    const candidates = [
      path.join(clientDownloadDir, task.task_id, ...relSegments),
      path.join(clientDownloadDir, queueRootBase, task.task_id, ...relSegments),
      path.join(clientDownloadDir, ...relSegments),
      path.join(clientDownloadDir, item.staged_filename || item.filename),
    ];

    for (const candidate of candidates) {
      if (isIncompleteDownloadName(candidate)) continue;
      if (fs.existsSync(candidate)) {
        const stat = fs.statSync(candidate);
        if (stat.isFile()) {
          return { foundPath: candidate, stat, incompleteSibling: null };
        }
      }
      const sibling = findIncompleteSibling(path.dirname(candidate), path.basename(candidate));
      if (sibling) {
        return { foundPath: null, stat: null, incompleteSibling: sibling };
      }
    }
    return { foundPath: null, stat: null, incompleteSibling: null };
  }

  async #scanOnce(clientDownloadDir, targetTasks) {
    const moveMode = this.settingsStore.settings.clientMoveMode || 'move';
    const defaultStrategy = this.settingsStore.settings.localConflictStrategy || 'skip';

    const report = {
      moved: [],
      skipped: [],
      downloading: [],
      missing: [],
      failed: [],
    };

    for (const task of targetTasks) {
      let taskChanged = false;
      const strategy = task.conflict_strategy || defaultStrategy;

      for (const item of task.items || []) {
        if (item.status === 'moved' || item.status === 'skipped') {
          continue;
        }

        const { foundPath, stat, incompleteSibling } = this.#findCandidateFilesForItem(
          clientDownloadDir,
          task,
          item
        );

        if (incompleteSibling) {
          report.downloading.push({
            task_id: task.task_id,
            filename: item.filename,
            path: incompleteSibling,
            reason: '检测到百度网盘未完成下载临时文件',
          });
          continue;
        }

        if (!foundPath || !stat) {
          report.missing.push({
            task_id: task.task_id,
            filename: item.filename,
            expected_size: item.expected_size,
          });
          continue;
        }

        if (hasCompanionIncompleteFile(foundPath)) {
          report.downloading.push({
            task_id: task.task_id,
            filename: item.filename,
            path: foundPath,
            reason: '存在伴随下载临时文件',
          });
          continue;
        }

        if (item.expected_size > 0 && stat.size !== item.expected_size) {
          report.downloading.push({
            task_id: task.task_id,
            filename: item.filename,
            path: foundPath,
            current_size: stat.size,
            expected_size: item.expected_size,
            reason: '文件大小尚未达到网盘元数据预期大小',
          });
          continue;
        }

        if (item.expected_size === 0) {
          await this.sleep(300);
          const stat2 = fs.statSync(foundPath);
          if (stat2.size !== stat.size || stat2.mtimeMs !== stat.mtimeMs) {
            report.downloading.push({
              task_id: task.task_id,
              filename: item.filename,
              path: foundPath,
              reason: '文件仍在写入中',
            });
            continue;
          }
        }

        try {
          const safeDest = resolveSafeLocalPath(task.local_dir, item.relative_path);
          const { action, finalPath } = resolveConflictTargetPath(safeDest, strategy);
          if (action === 'skip') {
            item.status = 'skipped';
            item.local_target_path = finalPath;
            taskChanged = true;
            report.skipped.push({
              task_id: task.task_id,
              filename: item.filename,
              local_path: finalPath,
            });
            continue;
          }

          moveOrCopyFile(foundPath, finalPath, moveMode);
          item.status = 'moved';
          item.local_target_path = finalPath;
          taskChanged = true;
          report.moved.push({
            task_id: task.task_id,
            filename: item.filename,
            source_path: foundPath,
            local_path: finalPath,
            mode: moveMode,
          });
        } catch (err) {
          report.failed.push({
            task_id: task.task_id,
            filename: item.filename,
            error: err?.message || String(err),
          });
        }
      }

      const items = task.items || [];
      const doneCount = items.filter((i) => i.status === 'moved' || i.status === 'skipped').length;
      const nextStatus =
        items.length > 0 && doneCount === items.length
          ? 'completed'
          : doneCount > 0
            ? 'partial'
            : 'pending';

      if (taskChanged || task.status !== nextStatus) {
        task.status = nextStatus;
        task.updated_at = new Date().toISOString();
        this.taskStore.upsertTask(task);
      }
    }

    return report;
  }

  async syncStagedDownloads({ taskId, waitSeconds = 0 } = {}) {
    const clientDownloadDir = String(this.settingsStore.settings.clientDownloadDir || '').trim();
    if (!clientDownloadDir) {
      throw new Error('尚未配置百度网盘桌面端本地下载目录 (clientDownloadDir)，请先在可视化设置页填写并保存。');
    }
    if (!fs.existsSync(clientDownloadDir)) {
      throw new Error(`配置的网盘桌面端本地下载目录不存在: ${clientDownloadDir}`);
    }

    let targetTasks = [];
    if (taskId) {
      const t = this.taskStore.getTask(taskId);
      if (!t) {
        throw new Error(`未找到任务记录: ${taskId}`);
      }
      targetTasks = [t];
    } else {
      targetTasks = this.taskStore.listTasks({ onlyPending: true });
    }

    if (targetTasks.length === 0) {
      return {
        moved: [],
        skipped: [],
        downloading: [],
        missing: [],
        failed: [],
        tasks: this.taskStore.listTasks(),
        message: '当前没有待搬运的大文件任务。',
      };
    }

    const maxWaitMs = Math.min(60, Math.max(0, Number(waitSeconds) || 0)) * 1000;
    const deadline = Date.now() + maxWaitMs;

    const aggregate = {
      moved: [],
      skipped: [],
      downloading: [],
      missing: [],
      failed: [],
    };

    while (true) {
      const activeTasks = targetTasks.filter((t) => t.status !== 'completed');
      if (activeTasks.length === 0) break;

      const pass = await this.#scanOnce(clientDownloadDir, activeTasks);
      aggregate.moved.push(...pass.moved);
      aggregate.skipped.push(...pass.skipped);
      aggregate.failed.push(...pass.failed);
      aggregate.downloading = pass.downloading;
      aggregate.missing = pass.missing;

      const allDone = targetTasks.every((t) => t.status === 'completed');
      if (allDone || Date.now() >= deadline) {
        break;
      }
      await this.sleep(Math.min(2000, Math.max(200, deadline - Date.now())));
    }

    return {
      ...aggregate,
      tasks: this.taskStore.listTasks(),
    };
  }
}
