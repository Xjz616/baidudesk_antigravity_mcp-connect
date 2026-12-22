import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');

// Codex 只安装 dist，避免把整个源码仓库和 node_modules 放进插件缓存。
function packageCodexPlugin() {
  const { name, version, author, repository, license } =
    JSON.parse(fs.readFileSync(path.join(rootDir, 'plugin.json'), 'utf8'));
  const writeManifest = (file, data) =>
    fs.writeFileSync(path.join(distDir, file), JSON.stringify(data, null, 2) + '\n');
  writeManifest('plugin.json', {
    $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
    name, version, author, repository, license,
    description: '浏览、搜索和管理百度网盘文件，查询容量，在网盘和工作目录之间传输文件。',
    extensions: {
      'com.openai': {
        interface: {
          displayName: '百度网盘',
          shortDescription: '搜索网盘、查询容量、上传或拉取文件',
          developerName: author.name,
          category: 'Productivity',
          capabilities: ['Read', 'Write'],
          brandColor: '#0055FF',
          logo: './assets/logo.svg',
          defaultPrompt: [
            '查看我的百度网盘还剩多少空间',
            '列出百度网盘根目录的前 20 项',
            '在百度网盘搜索文件名包含“报告”的文档',
          ],
        },
      },
    },
  });
  writeManifest('mcp.json', {
    $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
    mcpServers: {
      baidu_netdisk: {
        type: 'stdio',
        command: 'node',
        args: ['${PLUGIN_ROOT}/server.mjs', '--codex', '--data-dir', '${PLUGIN_DATA}'],
        cwd: '${PLUGIN_ROOT}',
      },
    },
  });
  for (const file of ['LICENSE', 'assets/logo.svg', 'skills/baidu-netdisk/SKILL.md']) {
    const dest = path.join(distDir, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(rootDir, file), dest);
  }
}

async function build() {
  fs.mkdirSync(distDir, { recursive: true });

  // 1. 构建自包含 MCP Server
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src', 'server', 'index.mjs')],
    outfile: path.join(distDir, 'server.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    banner: {
      js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
    },
    logLevel: 'info',
  });

  // 2. 构建并内联单文件 MCP App 可视化设置界面
  const uiResult = await esbuild.build({
    entryPoints: [path.join(rootDir, 'src', 'ui', 'app.ts')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: ['es2020'],
    minify: true,
    write: false,
  });

  const jsCode = uiResult.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');
  const cssCode = fs.readFileSync(path.join(rootDir, 'src', 'ui', 'styles.css'), 'utf8');
  const htmlTemplate = fs.readFileSync(path.join(rootDir, 'src', 'ui', 'index.html'), 'utf8');

  const finalHtml = htmlTemplate
    .replace('/*__INLINE_CSS__*/', () => cssCode)
    .replace('/*__INLINE_JS__*/', () => jsCode);

  const htmlOutPath = path.join(distDir, 'settings-app.html');
  fs.writeFileSync(htmlOutPath, finalHtml, 'utf8');
  packageCodexPlugin();

  const serverSizeKB = (fs.statSync(path.join(distDir, 'server.mjs')).size / 1024).toFixed(1);
  const htmlSizeKB = (fs.statSync(htmlOutPath).size / 1024).toFixed(1);
  console.log(`[build] dist/server.mjs: ${serverSizeKB} KB`);
  console.log(`[build] dist/settings-app.html: ${htmlSizeKB} KB`);
}

build().catch((err) => {
  console.error('[build] failed:', err);
  process.exit(1);
});
