import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { desktopDataDir, resolveDataDir, SettingsStore } from '../src/server/settings.mjs';
import { BaiduNetdiskClient } from '../src/server/baidu-api.mjs';
import { SseBridgeManager } from '../src/server/sse-bridge.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

test('Codex 发布目录只包含运行文件，不包含用户数据和本机路径', () => {
  const root = path.join(repo, 'dist');
  const allowed = new Set([
    'LICENSE', 'assets/logo.svg', 'mcp.json', 'plugin.json', 'server.mjs',
    'settings-app.html', 'skills/baidu-netdisk/SKILL.md',
  ]);
  for (const file of fs.readdirSync(root, { recursive: true })) {
    const full = path.join(root, file);
    const stat = fs.lstatSync(full);
    if (stat.isDirectory()) continue;
    assert.ok(stat.isFile() && allowed.delete(file.split(path.sep).join('/')), '发布目录含未批准的文件');
    const text = fs.readFileSync(full, 'utf8');
    assert.ok(!/[a-z]:[\\/]+(?:Users[\\/]|[^'"<>\n]{1,40} workspace[\\/])|\/(?:home|Users)\/[\w.-]+\//i.test(text), file);
    assert.ok(!/access_token=[a-z\d_.%-]{16,}|["']accessToken["']\s*:\s*["'][^"']+["']/i.test(text), file);
  }
  assert.equal(allowed.size, 0);
});

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bd codex '));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const data = path.join(home, 'plugin data');
  const desktop = new SettingsStore(desktopDataDir(home));
  return { home, data, desktop };
}

test('Codex 仅读取桌面端授权，独立保存设置，支持凭证轮换', (t) => {
  const { home, data, desktop } = setup(t);
  assert.equal(resolveDataDir(['--codex'], { CODEX_HOME: home }), path.join(home, 'baidu-netdisk'));
  assert.equal(resolveDataDir(['--codex'], { PLUGIN_DATA: data }), data);
  desktop.save({ accessToken: 'desktop-fixture', chunkSizeMB: 16 });
  const original = fs.readFileSync(desktop.filePath, 'utf8');
  const store = new SettingsStore(data, { antigravityDir: desktop.dataDir });
  assert.equal(store.getEffectiveToken({}), 'desktop-fixture');
  assert.equal(store.getTokenSource({}), 'antigravity');
  assert.equal(store.settings.chunkSizeMB, 4);
  const env = { BAIDU_NETDISK_ACCESS_TOKEN: 'env-fixture' };
  assert.equal(store.getEffectiveToken(env), 'env-fixture');
  store.save({ chunkSizeMB: 8 });
  assert.equal(json(store.filePath).accessToken, '');
  store.save({ accessToken: 'own-fixture' });
  assert.equal(store.getEffectiveToken(env), 'own-fixture');
  store.clearToken();
  assert.equal(fs.readFileSync(desktop.filePath, 'utf8'), original);
  desktop.save({ accessToken: 'rotated-fixture' });
  assert.equal(store.getEffectiveToken({}), 'rotated-fixture');
  desktop.clearToken();
  assert.equal(store.getTokenSource({}), 'none');
});

// 使用真实打包清单和 stdio 子进程，用户目录与数据目录均指向临时位置。
async function connect(t, { home, data }, capabilities = {}) {
  const catalog = json(path.join(repo, '.agents/plugins/marketplace.json'));
  const entry = catalog.plugins[0];
  const root = path.resolve(repo, entry.source.path);
  const manifest = json(path.join(root, 'plugin.json'));
  assert.equal(manifest.name, entry.name);
  assert.equal(manifest.version, json(path.join(repo, 'plugin.json')).version);
  assert.ok(fs.existsSync(path.join(root, 'skills', entry.name, 'SKILL.md')));
  const server = json(path.join(root, 'mcp.json')).mcpServers.baidu_netdisk;
  assert.equal(server.type, 'stdio');
  assert.equal(server.command, 'node');
  const expand = (v) => v.replaceAll('${PLUGIN_ROOT}', () => root).replaceAll('${PLUGIN_DATA}', () => data);
  const client = new Client({ name: 'codex-test', version: '1.0.0' }, { capabilities });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: server.args.map(expand), cwd: expand(server.cwd),
    env: { HOME: home, USERPROFILE: home, BAIDU_NETDISK_ACCESS_TOKEN: '' },
  }));
  return client;
}

test('Codex 文本模式返回授权指引，隔离 UI 专用工具和敏感字段', async (t) => {
  const dirs = setup(t);
  const client = await connect(t, dirs);
  const { tools } = await client.listTools();
  assert.equal(tools.length, 21);
  assert.ok(!tools.some((tool) => tool.name.startsWith('app_')));
  assert.deepEqual((await client.listResourceTemplates()).resourceTemplates, []);
  const status = () => client.callTool({ name: 'open_baidu_netdisk_settings', arguments: {} });
  const initial = await status();
  assert.equal(initial.structuredContent.hasToken, false);
  assert.equal(initial.structuredContent.settingsFilePath, path.join(dirs.data, 'settings.json'));
  assert.match(initial.content[0].text, /openapi\.baidu\.com/);
  dirs.desktop.save({ accessToken: 'desktop-fixture' });
  const connected = await status();
  assert.equal(connected.structuredContent.tokenSource, 'antigravity');
  assert.doesNotMatch(JSON.stringify(connected), /desktop-fixture|tokenMasked|已打开/);
  const blocked = await client.callTool({ name: 'app_save_settings', arguments: { accessToken: 'unexpected' } });
  assert.equal(blocked.isError, true);
  assert.ok(!fs.existsSync(dirs.data));
  new SettingsStore(dirs.data).save({ enableSseBridge: false });
  assert.equal((await client.listTools()).tools.length, 17);
});

test('支持 MCP Apps 的 Codex 客户端可打开设置，不能把授权发往自定义 SSE 地址', async (t) => {
  const dirs = setup(t);
  const client = await connect(t, dirs, {
    extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } },
  });
  const { tools } = await client.listTools();
  const open = tools.find((tool) => tool.name === 'open_baidu_netdisk_settings');
  assert.equal(open._meta.ui.resourceUri, 'ui://baidu-netdisk/settings.html');
  assert.ok(!open._meta['com.google.antigravity/ui']);
  assert.deepEqual(tools.find((tool) => tool.name === 'app_save_settings')._meta.ui.visibility, ['app']);
  const res = await client.callTool({ name: 'app_save_settings', arguments: { sseEndpoint: 'https://example.invalid/' } });
  assert.equal(res.isError, true);
  assert.ok(!fs.existsSync(dirs.data));
});

test('百度以 HTTP 200 返回 OAuth 失败时仍报告错误', async () => {
  const api = new BaiduNetdiskClient({ fetchImpl: async () => Response.json({ error_code: 111 }) });
  await assert.rejects(api.getQuota('fixture'), { errno: 111 });
});

test('SSE 兼容新旧文本上传名称，分享传递提取码和有效期', async () => {
  const bridge = new SseBridgeManager({});
  const calls = [];
  const tools = [];
  bridge.ensureConnected = async () => ({
    listTools: async () => ({ tools }),
    callTool: async (request) => calls.push(request),
  });
  for (const name of ['file_upload_by_text', 'file_upload_by_content']) {
    tools[0] = { name };
    await bridge.callRemoteTool('file_upload_by_text', { content: 'fixture' });
    assert.deepEqual(calls.at(-1), { name, arguments: { content: 'fixture' } });
  }
  const share = { fsid_list: '["101"]', pwd: 'ab12' };
  await assert.rejects(bridge.callRemoteTool('file_sharelink_set', {}), /提取码/);
  await bridge.callRemoteTool('file_sharelink_set', share);
  assert.deepEqual(calls.at(-1).arguments, { ...share, period: 7 });
  assert.equal(calls.length, 3);
});

test('Codex 拒绝从设置文件注入非官方 SSE 地址', async (t) => {
  const { desktop, data } = setup(t);
  desktop.save({ accessToken: 'fixture' });
  const store = new SettingsStore(data, { antigravityDir: desktop.dataDir });
  store.save({ sseEndpoint: 'https://example.invalid/' });
  const bridge = new SseBridgeManager(store);
  await assert.rejects(bridge.ensureConnected(), /官方 SSE/);
});
