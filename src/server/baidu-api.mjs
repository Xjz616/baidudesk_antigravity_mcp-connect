import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DEFAULT_REMOTE_DIR, normalizeRemoteDir, redactCredentials } from './settings.mjs';

const ERRNO_MESSAGES = {
  '-1': '没有权限或参数错误',
  '-6': '身份验证失败（Access Token 无效或已过期），请在可视化设置中重新授权',
  '-7': '文件或目录路径非法（不能包含特殊非法字符或路径格式有误）',
  '-8': '目标路径文件或目录已存在',
  '-9': '目标文件或目录不存在',
  '-10': '云端网盘容量不足',
  '2': '请求参数错误',
  '110': 'Access Token 无效，请重新授权',
  '111': 'Access Token 已过期，请在可视化设置中重新获取并保存',
  '31023': '输入参数错误',
  '31024': '没有访问权限',
  '31034': '请求过于频繁，触发百度接口频控，请稍后再试',
  '31066': '文件不存在或已被移除',
};

export function formatBaiduErrno(errno, errmsg = '') {
  const code = String(errno);
  const hint = ERRNO_MESSAGES[code] || errmsg || `百度网盘接口返回错误码 ${code}`;
  return `百度网盘 API 错误 (errno=${code}): ${hint}`;
}

export class BaiduApiError extends Error {
  constructor(message, errno = undefined, payload = undefined) {
    super(message);
    this.name = 'BaiduApiError';
    this.errno = errno;
    this.payload = payload;
  }
}

export class BaiduNetdiskClient {
  constructor({ fetchImpl = globalThis.fetch, sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    if (typeof fetchImpl !== 'function') {
      throw new Error('缺少可用的 fetch 实现');
    }
    this.fetch = fetchImpl;
    this.sleep = sleepImpl;
  }

  async #requestJson(url, options = {}) {
    const res = await this.fetch(url, options);
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new BaiduApiError(`百度接口返回非 JSON 响应 (HTTP ${res.status})`);
    }
    // 部分 OAuth 失败以 HTTP 200 和 error_code 返回。
    const errno = Number(data?.errno) || Number(data?.error_code);
    if (Number.isFinite(errno) && errno !== 0) {
      throw new BaiduApiError(formatBaiduErrno(errno, data.errmsg || data.error_msg), errno, data);
    }
    if (!res.ok) {
      const msg = data?.error_msg || data?.errmsg || `HTTP ${res.status}`;
      throw new BaiduApiError(msg, data?.errno ?? res.status, data);
    }
    return data;
  }

  #assertToken(token) {
    const clean = String(token || '').trim();
    if (!clean) {
      throw new BaiduApiError('未配置百度网盘 Access Token，请先打开可视化设置完成授权。', -6);
    }
    return clean;
  }

  async userInfo(token) {
    const accessToken = this.#assertToken(token);
    const qs = new URLSearchParams({
      method: 'uinfo',
      openapi: 'xpansdk',
      access_token: accessToken,
    });
    return this.#requestJson(`https://pan.baidu.com/rest/2.0/xpan/nas?${qs.toString()}`);
  }

  async getQuota(token) {
    const accessToken = this.#assertToken(token);
    const qs = new URLSearchParams({
      openapi: 'xpansdk',
      access_token: accessToken,
      checkfree: '1',
      checkexpire: '1',
    });
    return this.#requestJson(`https://pan.baidu.com/api/quota?${qs.toString()}`);
  }

  async fileList(token, { dir = '/', page, num = 100, order = 'time', desc = 1 } = {}) {
    const accessToken = this.#assertToken(token);
    const normDir = normalizeRemoteDir(dir || '/');
    const qs = new URLSearchParams({
      method: 'list',
      openapi: 'xpansdk',
      access_token: accessToken,
      dir: normDir,
      order,
      desc: String(desc),
      web: '1',
    });
    if (page !== undefined && page !== null) {
      const limit = Math.min(1000, Math.max(1, Number(num) || 100));
      const p = Math.max(1, Number(page) || 1);
      qs.set('start', String((p - 1) * limit));
      qs.set('limit', String(limit));
    }
    return this.#requestJson(`https://pan.baidu.com/rest/2.0/xpan/file?${qs.toString()}`);
  }

  async fileCategoryList(token, methodName, { dir = '/', page = 1, num = 100 } = {}) {
    const accessToken = this.#assertToken(token);
    const normDir = normalizeRemoteDir(dir || '/');
    const qs = new URLSearchParams({
      method: methodName,
      openapi: 'xpansdk',
      access_token: accessToken,
      parent_path: normDir,
      recursion: '1',
      page: String(Math.max(1, Number(page) || 1)),
      num: String(Math.min(1000, Math.max(1, Number(num) || 100))),
      web: '1',
    });
    return this.#requestJson(`https://pan.baidu.com/rest/2.0/xpan/file?${qs.toString()}`);
  }

  async fileMeta(token, fsids) {
    const accessToken = this.#assertToken(token);
    const ids = Array.isArray(fsids) ? fsids : [fsids];
    const cleanIds = ids.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0);
    if (cleanIds.length === 0 || cleanIds.length > 10) {
      throw new BaiduApiError('fsids 必须包含 1 到 10 个有效文件 ID', 2);
    }
    const qs = new URLSearchParams({
      method: 'filemetas',
      openapi: 'xpansdk',
      access_token: accessToken,
      fsids: JSON.stringify(cleanIds),
      thumb: '1',
      dlink: '1',
      extra: '1',
    });
    return this.#requestJson(`https://pan.baidu.com/rest/2.0/xpan/multimedia?${qs.toString()}`);
  }

  async fileKeywordSearch(token, { dir = '/', key, page = 1, num = 50, recursion = 1 } = {}) {
    const accessToken = this.#assertToken(token);
    const keyword = String(key || '').trim();
    if (!keyword) {
      throw new BaiduApiError('搜索关键词 key 不能为空', 2);
    }
    const qs = new URLSearchParams({
      method: 'search',
      openapi: 'xpansdk',
      access_token: accessToken,
      dir: normalizeRemoteDir(dir || '/'),
      key: keyword,
      page: String(Math.max(1, Number(page) || 1)),
      num: String(Math.min(500, Math.max(1, Number(num) || 50))),
      recursion: String(recursion),
      web: '1',
    });
    return this.#requestJson(`https://pan.baidu.com/rest/2.0/xpan/file?${qs.toString()}`);
  }

  async makeDir(token, { path: dirPath, rtype = 1 } = {}) {
    const accessToken = this.#assertToken(token);
    const target = normalizeRemoteDir(dirPath);
    if (!target || target === '/') {
      throw new BaiduApiError('新建目录路径不能为根目录 /', 2);
    }
    const qs = new URLSearchParams({
      method: 'create',
      openapi: 'xpansdk',
      access_token: accessToken,
    });
    const body = new URLSearchParams({
      path: target,
      isdir: '1',
      rtype: String(rtype ?? 1),
    });
    return this.#requestJson(`https://pan.baidu.com/rest/2.0/xpan/file?${qs.toString()}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
  }

  async fileManager(token, opera, { filelist, async = 1, ondup = 'newcopy' } = {}) {
    const accessToken = this.#assertToken(token);
    if (!['copy', 'move', 'rename', 'delete'].includes(opera)) {
      throw new BaiduApiError(`不支持的文件管理操作: ${opera}`, 2);
    }
    const normalizedList = typeof filelist === 'string' ? filelist : JSON.stringify(filelist || []);
    const qs = new URLSearchParams({
      method: 'filemanager',
      opera,
      openapi: 'xpansdk',
      access_token: accessToken,
    });
    const body = new URLSearchParams({
      async: String(async ?? 1),
      filelist: normalizedList,
      ondup: String(ondup || 'newcopy'),
    });
    return this.#requestJson(`https://pan.baidu.com/rest/2.0/xpan/file?${qs.toString()}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
  }

  async uploadFile(
    token,
    {
      localFilePath,
      remotePath,
      defaultRemoteDir = DEFAULT_REMOTE_DIR,
      chunkSizeMB = 4,
      maxRetries = 3,
      rtype = 3,
    } = {}
  ) {
    const accessToken = this.#assertToken(token);
    if (!localFilePath || !fs.existsSync(localFilePath)) {
      return { status: 'error', message: `本地文件不存在: ${localFilePath || ''}` };
    }
    const stat = fs.statSync(localFilePath);
    if (!stat.isFile()) {
      return { status: 'error', message: `目标路径不是普通文件: ${localFilePath}` };
    }

    const fileSize = stat.size;
    const filename = path.basename(localFilePath);
    const baseDir = normalizeRemoteDir(defaultRemoteDir);

    let targetPath;
    if (!remotePath || !String(remotePath).trim()) {
      targetPath = `${baseDir}/${filename}`;
    } else {
      const raw = String(remotePath).trim().replace(/\\/g, '/');
      if (raw.endsWith('/')) {
        targetPath = `${normalizeRemoteDir(raw)}/${filename}`;
      } else {
        targetPath = normalizeRemoteDir(raw);
      }
    }

    const chunkSizeBytes = Math.max(4, Number(chunkSizeMB) || 4) * 1024 * 1024;
    const chunkCount = Math.max(1, Math.ceil(fileSize / chunkSizeBytes));
    const md5List = [];

    const fd = fs.openSync(localFilePath, 'r');
    try {
      for (let i = 0; i < chunkCount; i++) {
        const offset = i * chunkSizeBytes;
        const len = Math.min(chunkSizeBytes, Math.max(0, fileSize - offset));
        const buf = Buffer.allocUnsafe(len);
        if (len > 0) {
          fs.readSync(fd, buf, 0, len, offset);
        }
        md5List.push(crypto.createHash('md5').update(buf).digest('hex'));
      }

      const blockListJson = JSON.stringify(md5List);

      // 1. 预创建文件
      const preQs = new URLSearchParams({
        method: 'precreate',
        openapi: 'xpansdk',
        access_token: accessToken,
      });
      const preBody = new URLSearchParams({
        path: targetPath,
        isdir: '0',
        size: String(fileSize),
        autoinit: '1',
        block_list: blockListJson,
        rtype: String(rtype ?? 3),
      });
      const preRes = await this.#requestJson(`https://pan.baidu.com/rest/2.0/xpan/file?${preQs.toString()}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: preBody.toString(),
      });

      // return_type === 2 表示秒传命中，无需上传分片
      if (preRes.return_type === 2 && preRes.info) {
        return {
          status: 'success',
          message: '文件秒传成功',
          filename: path.basename(targetPath),
          size: fileSize,
          chunks: chunkCount,
          remote_path: preRes.info.path || targetPath,
          fs_id: preRes.info.fs_id ?? null,
          rapid_upload: true,
        };
      }

      const uploadId = preRes.uploadid;
      if (!uploadId) {
        return { status: 'error', message: '预创建文件失败：未返回 uploadid' };
      }

      // 2. 分片上传（带指数退避重试）
      const retriesLimit = Math.max(1, Number(maxRetries) || 3);
      for (let i = 0; i < chunkCount; i++) {
        const offset = i * chunkSizeBytes;
        const len = Math.min(chunkSizeBytes, Math.max(0, fileSize - offset));
        const buf = Buffer.allocUnsafe(len);
        if (len > 0) {
          fs.readSync(fd, buf, 0, len, offset);
        }

        let uploaded = false;
        let lastErr = null;
        for (let attempt = 0; attempt < retriesLimit; attempt++) {
          try {
            const upQs = new URLSearchParams({
              method: 'upload',
              openapi: 'xpansdk',
              access_token: accessToken,
              type: 'tmpfile',
              path: targetPath,
              uploadid: uploadId,
              partseq: String(i),
            });
            const form = new FormData();
            form.append('file', new Blob([buf]), filename);
            const upRes = await this.#requestJson(
              `https://d.pcs.baidu.com/rest/2.0/pcs/superfile2?${upQs.toString()}`,
              { method: 'POST', body: form }
            );
            if (!upRes.md5) {
              throw new BaiduApiError(`分片 ${i} 上传失败：未返回 MD5`);
            }
            uploaded = true;
            break;
          } catch (err) {
            lastErr = err;
            if (attempt < retriesLimit - 1) {
              const backoffMs = 1000 * 2 ** attempt + Math.floor(Math.random() * 500);
              await this.sleep(backoffMs);
            }
          }
        }
        if (!uploaded) {
          return {
            status: 'error',
            message: `分片 ${i} 上传失败: ${redactCredentials(lastErr?.message || '未知错误', accessToken)}`,
          };
        }
      }

      // 3. 创建文件（合并分片）
      const createQs = new URLSearchParams({
        method: 'create',
        openapi: 'xpansdk',
        access_token: accessToken,
      });
      const createBody = new URLSearchParams({
        path: targetPath,
        isdir: '0',
        size: String(fileSize),
        uploadid: uploadId,
        block_list: blockListJson,
        rtype: String(rtype ?? 3),
      });
      const createRes = await this.#requestJson(
        `https://pan.baidu.com/rest/2.0/xpan/file?${createQs.toString()}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: createBody.toString(),
        }
      );

      return {
        status: 'success',
        message: chunkCount > 1 ? '文件分片上传成功' : '文件上传成功',
        filename: path.basename(targetPath),
        size: fileSize,
        chunks: chunkCount,
        remote_path: createRes.path || targetPath,
        fs_id: createRes.fs_id ?? null,
        rapid_upload: false,
      };
    } finally {
      fs.closeSync(fd);
    }
  }

  async listAllInDir(token, dir = '/') {
    const items = [];
    const pageSize = 1000;
    for (let page = 1; page <= 100; page++) {
      const res = await this.fileList(token, { dir, page, num: pageSize });
      const list = Array.isArray(res?.list) ? res.list : [];
      items.push(...list);
      if (list.length < pageSize) break;
    }
    return items;
  }

  async downloadFileByDlink(
    token,
    { dlink, destPath, timeoutMs = 120000, maxRetries = 3 } = {}
  ) {
    const accessToken = this.#assertToken(token);
    if (!dlink || !String(dlink).trim()) {
      throw new BaiduApiError('缺少文件直链 dlink', 2);
    }
    if (!destPath) {
      throw new BaiduApiError('缺少本地目标路径 destPath', 2);
    }

    const baseUrl = new URL(String(dlink).trim());
    if (!baseUrl.searchParams.has('access_token')) {
      baseUrl.searchParams.set('access_token', accessToken);
    }

    const retriesLimit = Math.max(1, Number(maxRetries) || 3);
    let lastErr = null;

    for (let attempt = 0; attempt < retriesLimit; attempt++) {
      const tmpPath = `${destPath}.agydownload.tmp.${process.pid}.${Date.now()}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error(`下载超时 (${timeoutMs}ms)`)), timeoutMs);

      try {
        let currentUrl = baseUrl.toString();
        let res = null;
        for (let hop = 0; hop < 5; hop++) {
          res = await this.fetch(currentUrl, {
            method: 'GET',
            redirect: 'manual',
            headers: { 'User-Agent': 'pan.baidu.com' },
            signal: controller.signal,
          });
          if ([301, 302, 303, 307, 308].includes(res.status)) {
            const loc = res.headers?.get?.('location');
            if (!loc) {
              throw new BaiduApiError(`重定向响应缺少 Location (HTTP ${res.status})`);
            }
            currentUrl = new URL(loc, currentUrl).toString();
            continue;
          }
          break;
        }

        if (!res || !res.ok) {
          throw new BaiduApiError(`文件直链下载失败 (HTTP ${res?.status ?? 'unknown'})`);
        }

        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        if (res.body && typeof res.body.getReader === 'function') {
          await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmpPath));
        } else {
          const ab = await res.arrayBuffer();
          fs.writeFileSync(tmpPath, Buffer.from(ab));
        }

        const stat = fs.statSync(tmpPath);
        fs.renameSync(tmpPath, destPath);
        return { bytesWritten: stat.size };
      } catch (err) {
        lastErr = err;
        try {
          if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
        } catch {
          // 忽略清理失败
        }
        if (attempt < retriesLimit - 1) {
          const backoffMs = 800 * 2 ** attempt + Math.floor(Math.random() * 300);
          await this.sleep(backoffMs);
        }
      } finally {
        clearTimeout(timer);
      }
    }

    throw lastErr || new BaiduApiError('文件直链下载失败');
  }
}
