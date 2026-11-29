import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');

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

  const serverSizeKB = (fs.statSync(path.join(distDir, 'server.mjs')).size / 1024).toFixed(1);
  const htmlSizeKB = (fs.statSync(htmlOutPath).size / 1024).toFixed(1);
  console.log(`[build] dist/server.mjs: ${serverSizeKB} KB`);
  console.log(`[build] dist/settings-app.html: ${htmlSizeKB} KB`);
}

build().catch((err) => {
  console.error('[build] failed:', err);
  process.exit(1);
});
