import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const targetDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'baidu-netdisk');

const RUNTIME_FILES = ['plugin.json', 'mcp_config.json', 'README.md'];
const RUNTIME_DIRS = ['assets', 'skills', 'rules', 'dist'];

function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function installLocal() {
  if (!fs.existsSync(path.join(rootDir, 'dist', 'server.mjs'))) {
    throw new Error('缺少 dist/server.mjs，请先运行 npm run build');
  }

  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.mkdirSync(targetDir, { recursive: true });

  for (const file of RUNTIME_FILES) {
    const src = path.join(rootDir, file);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(targetDir, file));
    }
  }

  for (const dir of RUNTIME_DIRS) {
    const src = path.join(rootDir, dir);
    if (fs.existsSync(src)) {
      copyDirRecursive(src, path.join(targetDir, dir));
    }
  }

  console.log(`[install:local] 已将 baidu-netdisk 插件安装到: ${targetDir}`);
}

installLocal();
