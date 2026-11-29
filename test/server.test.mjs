import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BaiduApiError, BaiduNetdiskClient } from '../src/server/baidu-api.mjs';
import { maskToken, normalizeRemoteDir, SettingsStore } from '../src/server/settings.mjs';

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
      accessToken: 'my_secret_token_abcd1234',
      defaultRemoteDir: '来自：mcp_server/测试/',
      chunkSizeMB: 8,
      maxRetries: 4,
      enableSseBridge: false,
    });
    assert.equal(saved.hasToken, true);
    assert.equal(saved.tokenMasked, 'my_s****1234');
    assert.equal(saved.tokenSource, 'settings');
    assert.equal(saved.defaultRemoteDir, '/来自：mcp_server/测试');
    assert.equal(saved.chunkSizeMB, 8);
    assert.equal(saved.maxRetries, 4);
    assert.equal(saved.enableSseBridge, false);

    // 重新实例读取，验证持久化生效
    const reloaded = new SettingsStore(tmpDir);
    assert.equal(reloaded.getEffectiveToken({}), 'my_secret_token_abcd1234');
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

    const resourcesRes = await rpc(3, 'resources/list');
    assert.equal(resourcesRes.result.resources[0].uri, 'ui://baidu-netdisk/settings.html');
    assert.equal(resourcesRes.result.resources[0].mimeType, 'text/html;profile=mcp-app');

    const readRes = await rpc(4, 'resources/read', { uri: 'ui://baidu-netdisk/settings.html' });
    const html = readRes.result.contents[0].text;
    assert.match(html, /百度网盘/);
    assert.match(html, /<script>/);

    const saveRes = await rpc(5, 'tools/call', {
      name: 'app_save_settings',
      arguments: { accessToken: 'e2e_tok_987654321', chunkSizeMB: 16 },
    });
    assert.equal(saveRes.result.isError, undefined);

    const stateRes = await rpc(6, 'tools/call', { name: 'app_get_state', arguments: {} });
    assert.equal(stateRes.result.structuredContent.settings.hasToken, true);
    assert.equal(stateRes.result.structuredContent.settings.tokenMasked, 'e2e_****4321');
    assert.equal(stateRes.result.structuredContent.settings.chunkSizeMB, 16);
  } finally {
    child.stdin.end();
    child.kill();
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
});
