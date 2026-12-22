import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BaiduApiError, BaiduNetdiskClient } from '../src/server/baidu-api.mjs';
import {
  PathTraversalError,
  PullManager,
  PullTaskStore,
  isIncompleteDownloadName,
  resolveConflictTargetPath,
  resolveSafeLocalPath,
} from '../src/server/pull-manager.mjs';
import { maskToken, normalizeRemoteDir, redactCredentials, SettingsStore } from '../src/server/settings.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('settings.mjs: 持久化读写、脱敏、环境变量兜底与清除', () => {
  const tmpDir = makeTempDir('bd-settings-');
  try {
    const store = new SettingsStore(tmpDir);
    assert.equal(store.getEffectiveToken({}), '');
    assert.equal(store.getEffectiveToken({ BAIDU_NETDISK_ACCESS_TOKEN: 'env_token_123456' }), 'env_token_123456');
    assert.equal(store.getTokenSource({ BAIDU_NETDISK_ACCESS_TOKEN: 'env_token_123456' }), 'env');

    const saved = store.save({
      accessToken: 'test-fixture',
      defaultRemoteDir: '来自：mcp_server/测试/',
      chunkSizeMB: 8,
      maxRetries: 4,
      enableSseBridge: false,
    });
    assert.equal(saved.hasToken, true);
    assert.equal(saved.tokenMasked, '****');
    assert.ok(!JSON.stringify(saved).includes('test-fixture'));
    assert.equal(saved.tokenSource, 'settings');
    assert.equal(saved.defaultRemoteDir, '/来自：mcp_server/测试');
    assert.equal(saved.chunkSizeMB, 8);
    assert.equal(saved.maxRetries, 4);
    assert.equal(saved.enableSseBridge, false);

    // 重新实例读取，验证持久化生效
    const reloaded = new SettingsStore(tmpDir);
    assert.equal(reloaded.getEffectiveToken({}), 'test-fixture');
    assert.equal(reloaded.settings.chunkSizeMB, 8);

    const cleared = reloaded.clearToken();
    assert.equal(cleared.hasToken, false);
    assert.equal(cleared.tokenMasked, '');
    assert.equal(maskToken('1234'), '****');
    assert.equal(normalizeRemoteDir('///a//b/'), '/a/b');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('诊断信息移除访问凭证和编码后的参数，避免回显原始响应', async () => {
  const token = 'sample+/value';
  const raw = `${token} ${encodeURIComponent(token)} ?access_token=example&refresh_token=previous`;
  assert.equal(redactCredentials(raw, token), '**** **** ?access_token=****&refresh_token=****');
  const client = new BaiduNetdiskClient({ fetchImpl: async () => new Response(raw, { status: 502 }) });
  await assert.rejects(client.getQuota(token), { message: '百度接口返回非 JSON 响应 (HTTP 502)' });
});

test('baidu-api.mjs: 小文件上传、多分片上传与秒传命中', async () => {
  const tmpDir = makeTempDir('bd-upload-');
  try {
    // 1. 小文件上传
    const smallFile = path.join(tmpDir, 'hello.txt');
    fs.writeFileSync(smallFile, 'hello baidu netdisk');

    const calls = [];
    const mockFetch = async (url, opts = {}) => {
      calls.push({ url, method: opts.method || 'GET', body: opts.body });
      if (url.includes('method=precreate')) {
        return new Response(JSON.stringify({ errno: 0, uploadid: 'up_small_1', return_type: 1 }), { status: 200 });
      }
      if (url.includes('method=upload')) {
        return new Response(JSON.stringify({ md5: 'deadbeef' }), { status: 200 });
      }
      if (url.includes('method=create')) {
        return new Response(JSON.stringify({ errno: 0, fs_id: 998877, path: '/来自：mcp_server/hello.txt' }), {
          status: 200,
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const client = new BaiduNetdiskClient({ fetchImpl: mockFetch, sleepImpl: async () => {} });
    const smallRes = await client.uploadFile('tok_123', { localFilePath: smallFile });
    assert.equal(smallRes.status, 'success');
    assert.equal(smallRes.chunks, 1);
    assert.equal(smallRes.fs_id, 998877);
    assert.equal(calls.filter((c) => c.url.includes('method=upload')).length, 1);

    // 2. 大文件多分片上传（超过 4MB）
    const largeFile = path.join(tmpDir, 'big.bin');
    const buf = Buffer.alloc(4 * 1024 * 1024 + 512, 0x61);
    fs.writeFileSync(largeFile, buf);

    const partSeqs = [];
    const multiFetch = async (url) => {
      if (url.includes('method=precreate')) {
        return new Response(JSON.stringify({ errno: 0, uploadid: 'up_big_2', return_type: 1 }), { status: 200 });
      }
      if (url.includes('method=upload')) {
        const u = new URL(url);
        partSeqs.push(u.searchParams.get('partseq'));
        return new Response(JSON.stringify({ md5: 'chunkmd5' }), { status: 200 });
      }
      if (url.includes('method=create')) {
        return new Response(JSON.stringify({ errno: 0, fs_id: 112233, path: '/custom/big.bin' }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const multiClient = new BaiduNetdiskClient({ fetchImpl: multiFetch, sleepImpl: async () => {} });
    const largeRes = await multiClient.uploadFile('tok_123', {
      localFilePath: largeFile,
      remotePath: '/custom/',
      chunkSizeMB: 4,
    });
    assert.equal(largeRes.status, 'success');
    assert.equal(largeRes.chunks, 2);
    assert.deepEqual(partSeqs, ['0', '1']);
    assert.equal(largeRes.remote_path, '/custom/big.bin');

    // 3. 秒传命中
    const rapidClient = new BaiduNetdiskClient({
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ errno: 0, return_type: 2, info: { fs_id: 5566, path: '/来自：mcp_server/hello.txt' } }),
          { status: 200 }
        ),
    });
    const rapidRes = await rapidClient.uploadFile('tok_123', { localFilePath: smallFile });
    assert.equal(rapidRes.status, 'success');
    assert.equal(rapidRes.rapid_upload, true);
    assert.equal(rapidRes.fs_id, 5566);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('baidu-api.mjs: 列表、容量与错误码映射', async () => {
  const client = new BaiduNetdiskClient({
    fetchImpl: async (url) => {
      if (url.includes('/api/quota')) {
        return new Response(JSON.stringify({ errno: 0, total: 1000, used: 200, free: 800 }), { status: 200 });
      }
      if (url.includes('method=list')) {
        return new Response(JSON.stringify({ errno: -6, errmsg: 'invalid token' }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    },
  });

  const quota = await client.getQuota('tok_abc');
  assert.equal(quota.total, 1000);

  await assert.rejects(() => client.fileList('tok_abc', { dir: '/' }), (err) => {
    assert(err instanceof BaiduApiError);
    assert.equal(err.errno, -6);
    assert.match(err.message, /Access Token/);
    return true;
  });
});

test('dist/server.mjs: MCP Stdio 端到端握手、UI 资源与设置持久化', async () => {
  const serverEntry = path.join(rootDir, 'dist', 'server.mjs');
  assert.ok(fs.existsSync(serverEntry), '请先运行 npm run build 生成 dist/server.mjs');

  const tmpDataDir = makeTempDir('bd-mcp-e2e-');
  const child = spawn(process.execPath, [serverEntry, '--data-dir', tmpDataDir], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let buffer = '';
  const pending = new Map();

  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve } = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });

  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 8000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    const initRes = await rpc(1, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'e2e-test', version: '1.0.0' },
    });
    assert.ok(initRes.result?.capabilities?.tools);
    assert.ok(initRes.result?.capabilities?.resources);

    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    const toolsRes = await rpc(2, 'tools/list');
    const settingsTool = toolsRes.result.tools.find((t) => t.name === 'open_baidu_netdisk_settings');
    assert.ok(settingsTool, '缺少 open_baidu_netdisk_settings');
    assert.equal(settingsTool._meta?.ui?.resourceUri, 'ui://baidu-netdisk/settings.html');
    assert.equal(settingsTool._meta?.['com.google.antigravity/ui']?.entrypoints?.length, 2);
    assert.ok(toolsRes.result.tools.some((t) => t.name === 'smart_pull_to_workspace'), '缺少 smart_pull_to_workspace');
    assert.ok(toolsRes.result.tools.some((t) => t.name === 'sync_staged_downloads'), '缺少 sync_staged_downloads');

    const resourcesRes = await rpc(3, 'resources/list');
    assert.equal(resourcesRes.result.resources[0].uri, 'ui://baidu-netdisk/settings.html');
    assert.equal(resourcesRes.result.resources[0].mimeType, 'text/html;profile=mcp-app');

    const readRes = await rpc(4, 'resources/read', { uri: 'ui://baidu-netdisk/settings.html' });
    const html = readRes.result.contents[0].text;
    assert.match(html, /百度网盘/);
    assert.match(html, /<script>/);

    const saveRes = await rpc(5, 'tools/call', {
      name: 'app_save_settings',
      arguments: {
        accessToken: 'e2e-fixture',
        chunkSizeMB: 16,
        directDownloadMaxMb: 80,
        localConflictStrategy: 'rename',
        clientDownloadDir: tmpDataDir,
        cloudQueueRoot: '/_custom_queue',
        clientMoveMode: 'copy',
      },
    });
    assert.equal(saveRes.result.isError, undefined);

    const stateRes = await rpc(6, 'tools/call', { name: 'app_get_state', arguments: {} });
    assert.equal(stateRes.result.structuredContent.settings.hasToken, true);
    assert.equal(stateRes.result.structuredContent.settings.tokenMasked, '****');
    assert.ok(!JSON.stringify(stateRes).includes('e2e-fixture'));
    assert.equal(stateRes.result.structuredContent.settings.chunkSizeMB, 16);
    assert.equal(stateRes.result.structuredContent.settings.directDownloadMaxMb, 80);
    assert.equal(stateRes.result.structuredContent.settings.localConflictStrategy, 'rename');
    assert.equal(stateRes.result.structuredContent.settings.clientDownloadDir, tmpDataDir);
    assert.equal(stateRes.result.structuredContent.settings.cloudQueueRoot, '/_custom_queue');
    assert.equal(stateRes.result.structuredContent.settings.clientMoveMode, 'copy');
  } finally {
    child.stdin.end();
    child.kill();
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
});

test('pull-manager: 路径穿越拦截与重名策略 (skip/overwrite/rename)', () => {
  const tmpDir = makeTempDir('bd-path-');
  try {
    const okPath = resolveSafeLocalPath(tmpDir, 'docs/sub/hello.txt');
    assert.equal(okPath, path.join(path.resolve(tmpDir), 'docs', 'sub', 'hello.txt'));

    for (const evil of ['../etc/passwd', 'sub/../../out.txt', '/abs/path.txt', 'C:\\evil.txt', '']) {
      assert.throws(() => resolveSafeLocalPath(tmpDir, evil), PathTraversalError);
    }

    const existing = path.join(tmpDir, 'dup.txt');
    fs.writeFileSync(existing, 'old');

    assert.deepEqual(resolveConflictTargetPath(existing, 'skip'), { action: 'skip', finalPath: existing });
    assert.deepEqual(resolveConflictTargetPath(existing, 'overwrite'), { action: 'write', finalPath: existing });
    const renamed = resolveConflictTargetPath(existing, 'rename');
    assert.equal(renamed.action, 'write');
    assert.equal(renamed.finalPath, path.join(tmpDir, 'dup (1).txt'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('pull-manager: 按体积自动分流（小文件直拉带302与UA + 大文件云端归集持久化）', async () => {
  const dataDir = makeTempDir('bd-pull-data-');
  const workDir = makeTempDir('bd-pull-work-');
  try {
    const store = new SettingsStore(dataDir);
    store.save({ accessToken: 'tok_pull_test', directDownloadMaxMb: 1, localConflictStrategy: 'skip' });
    const taskStore = new PullTaskStore(dataDir);

    const downloadHeaders = [];
    const createdDirs = [];
    const copyOps = [];

    const mockFetch = async (url, opts = {}) => {
      if (url.includes('method=list')) {
        return new Response(
          JSON.stringify({
            errno: 0,
            list: [
              { fs_id: 101, path: '/small.txt', server_filename: 'small.txt', size: 12, isdir: 0 },
              { fs_id: 102, path: '/big.zip', server_filename: 'big.zip', size: 2 * 1024 * 1024, isdir: 0 },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.includes('method=filemetas')) {
        return new Response(
          JSON.stringify({
            errno: 0,
            list: [{ fs_id: 101, dlink: 'https://d.pcs.baidu.com/file/small.txt' }],
          }),
          { status: 200 }
        );
      }
      if (url.startsWith('https://d.pcs.baidu.com/file/small.txt')) {
        downloadHeaders.push(opts.headers?.['User-Agent']);
        return new Response(null, {
          status: 302,
          headers: { location: 'https://cdn.pcs.baidu.com/real/small.txt' },
        });
      }
      if (url.startsWith('https://cdn.pcs.baidu.com/real/small.txt')) {
        downloadHeaders.push(opts.headers?.['User-Agent']);
        return new Response('small-content', { status: 200 });
      }
      if (url.includes('method=create')) {
        const body = new URLSearchParams(opts.body);
        createdDirs.push(body.get('path'));
        return new Response(JSON.stringify({ errno: 0, path: body.get('path') }), { status: 200 });
      }
      if (url.includes('method=filemanager') && url.includes('opera=copy')) {
        const body = new URLSearchParams(opts.body);
        copyOps.push(...JSON.parse(body.get('filelist')));
        return new Response(JSON.stringify({ errno: 0 }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const apiClient = new BaiduNetdiskClient({ fetchImpl: mockFetch, sleepImpl: async () => {} });
    const manager = new PullManager({ settingsStore: store, apiClient, taskStore, sleepImpl: async () => {} });

    const res = await manager.smartPullToWorkspace({
      remotePaths: ['/small.txt', '/big.zip'],
      localDir: workDir,
    });

    assert.equal(res.summary.small_files_count, 1);
    assert.equal(res.summary.large_files_count, 1);
    assert.equal(res.small_files.succeeded.length, 1);
    assert.equal(fs.readFileSync(path.join(workDir, 'small.txt'), 'utf8'), 'small-content');
    assert.deepEqual(downloadHeaders, ['pan.baidu.com', 'pan.baidu.com']);

    assert.ok(res.large_files_task);
    assert.equal(res.large_files_task.items.length, 1);
    assert.equal(res.large_files_task.items[0].filename, 'big.zip');
    assert.ok(createdDirs.some((d) => d.startsWith('/_antigravity_download_queue/task_')));
    assert.equal(copyOps.length, 1);
    assert.equal(taskStore.listTasks().length, 1);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('pull-manager: .baiduyun.p.downloading 过滤、大小校验与搬运状态更新', async () => {
  const dataDir = makeTempDir('bd-sync-data-');
  const workDir = makeTempDir('bd-sync-work-');
  const clientDir = makeTempDir('bd-sync-client-');
  try {
    assert.equal(isIncompleteDownloadName('movie.mp4.baiduyun.p.downloading'), true);
    assert.equal(isIncompleteDownloadName('archive.zip.tmp'), true);
    assert.equal(isIncompleteDownloadName('done.zip'), false);

    const store = new SettingsStore(dataDir);
    store.save({
      accessToken: 'tok_sync',
      clientDownloadDir: clientDir,
      clientMoveMode: 'move',
      localConflictStrategy: 'skip',
    });
    const taskStore = new PullTaskStore(dataDir);
    const taskId = 'task_20261130_100000_abcd';
    const stagedDir = path.join(clientDir, taskId);
    fs.mkdirSync(stagedDir, { recursive: true });

    taskStore.upsertTask({
      task_id: taskId,
      status: 'pending',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      local_dir: workDir,
      conflict_strategy: 'skip',
      cloud_queue_root: '/_antigravity_download_queue',
      cloud_queue_dir: `/_antigravity_download_queue/${taskId}`,
      cloud_web_url: 'https://pan.baidu.com/disk/main',
      items: [
        {
          fs_id: 201,
          remote_path: '/a.bin',
          filename: 'a.bin',
          expected_size: 10,
          relative_path: 'a.bin',
          staged_relative_path: 'a.bin',
          staged_filename: 'a.bin',
          status: 'pending',
        },
        {
          fs_id: 202,
          remote_path: '/b.bin',
          filename: 'b.bin',
          expected_size: 5,
          relative_path: 'sub/b.bin',
          staged_relative_path: 'sub/b.bin',
          staged_filename: 'b.bin',
          status: 'pending',
        },
      ],
    });

    // a.bin 只有未完成后缀文件，b.bin 大小尚未达到预期 (3 != 5)
    fs.writeFileSync(path.join(stagedDir, 'a.bin.baiduyun.p.downloading'), '12345');
    fs.mkdirSync(path.join(stagedDir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(stagedDir, 'sub', 'b.bin'), '123');

    const apiClient = new BaiduNetdiskClient({ fetchImpl: async () => new Response('{}'), sleepImpl: async () => {} });
    const manager = new PullManager({ settingsStore: store, apiClient, taskStore, sleepImpl: async () => {} });

    const pass1 = await manager.syncStagedDownloads({ taskId });
    assert.equal(pass1.moved.length, 0);
    assert.equal(pass1.downloading.length, 2);

    // 模拟两个文件都下载完成
    fs.unlinkSync(path.join(stagedDir, 'a.bin.baiduyun.p.downloading'));
    fs.writeFileSync(path.join(stagedDir, 'a.bin'), '0123456789');
    fs.writeFileSync(path.join(stagedDir, 'sub', 'b.bin'), '12345');

    const pass2 = await manager.syncStagedDownloads({ taskId });
    assert.equal(pass2.moved.length, 2);
    assert.equal(fs.readFileSync(path.join(workDir, 'a.bin'), 'utf8'), '0123456789');
    assert.equal(fs.readFileSync(path.join(workDir, 'sub', 'b.bin'), 'utf8'), '12345');
    assert.equal(fs.existsSync(path.join(stagedDir, 'a.bin')), false); // move 模式已移除原文件
    assert.equal(taskStore.getTask(taskId).status, 'completed');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(clientDir, { recursive: true, force: true });
  }
});
