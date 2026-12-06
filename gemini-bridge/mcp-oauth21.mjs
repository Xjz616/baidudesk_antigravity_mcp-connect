import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const ACCESS_TOKEN_TTL_SEC = 24 * 3600; // 24 hours
const REFRESH_TOKEN_TTL_SEC = 90 * 24 * 3600; // 90 days
const AUTH_CODE_TTL_SEC = 120; // 2 minutes
const PENDING_TTL_SEC = 300; // 5 minutes
const MAX_ATTEMPTS = 5;

function base64Url(buf) {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function sha256Hex(str) {
  return crypto.createHash("sha256").update(String(str || ""), "utf8").digest("hex");
}

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function readBody(req, maxBytes = 65536) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new Error("BODY_TOO_LARGE");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(res, status, obj, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(obj));
}

function sendHtml(res, status, htmlText) {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
  });
  res.end(htmlText);
}

function appendQueryParams(baseUrl, params) {
  const u = new URL(baseUrl);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") {
      u.searchParams.set(k, String(v));
    }
  }
  return u.toString();
}

export function ensurePassphraseFile(passphraseFile) {
  fs.mkdirSync(path.dirname(passphraseFile), { recursive: true });
  if (fs.existsSync(passphraseFile)) {
    const existing = fs.readFileSync(passphraseFile, "utf8").trim();
    if (existing) return existing;
  }
  // 16-char readable passphrase without ambiguous chars
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";
  const bytes = crypto.randomBytes(16);
  let pass = "";
  for (let i = 0; i < 16; i++) {
    pass += alphabet[bytes[i] % alphabet.length];
  }
  fs.writeFileSync(passphraseFile, `${pass}\n`, { encoding: "utf8", mode: 0o600 });
  return pass;
}

export function createMcpOAuth21({
  serviceName,
  publicDomain,
  secretPath,
  storeFile,
  passphraseFile,
  enabled = false,
}) {
  const origin = publicDomain ? `https://${publicDomain}` : "http://127.0.0.1";
  const resourceUrl = `${origin}${secretPath}`;
  const prmUrl = `${origin}/.well-known/oauth-protected-resource`;

  const pendingMap = new Map();
  const codeMap = new Map();

  function loadStore() {
    try {
      if (fs.existsSync(storeFile)) {
        const parsed = JSON.parse(fs.readFileSync(storeFile, "utf8").replace(/^\uFEFF/, ""));
        if (parsed && typeof parsed === "object") {
          return {
            clients: parsed.clients && typeof parsed.clients === "object" ? parsed.clients : {},
            accessTokens: parsed.accessTokens && typeof parsed.accessTokens === "object" ? parsed.accessTokens : {},
            refreshTokens: parsed.refreshTokens && typeof parsed.refreshTokens === "object" ? parsed.refreshTokens : {},
          };
        }
      }
    } catch {}
    return { clients: {}, accessTokens: {}, refreshTokens: {} };
  }

  let store = loadStore();

  function saveStore() {
    const now = Math.floor(Date.now() / 1000);
    for (const [k, v] of Object.entries(store.accessTokens)) {
      if (!v || v.exp <= now) delete store.accessTokens[k];
    }
    for (const [k, v] of Object.entries(store.refreshTokens)) {
      if (!v || v.exp <= now) delete store.refreshTokens[k];
    }
    fs.mkdirSync(path.dirname(storeFile), { recursive: true });
    fs.writeFileSync(storeFile, `${JSON.stringify(store, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  }

  function readPassphrase() {
    if (!passphraseFile || !fs.existsSync(passphraseFile)) return "";
    return fs.readFileSync(passphraseFile, "utf8").trim();
  }

  function renderConsentHtml(pending, errorMsg = "") {
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(serviceName)} · 授权确认</title>
<style>
  body { margin:0; padding:24px; background:#0d1117; color:#e6edf3; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; display:flex; align-items:center; justify-content:center; min-height:100vh; box-sizing:border-box; }
  .card { width:100%; max-width:440px; background:#161b22; border:1px solid #30363d; border-radius:14px; padding:24px; box-shadow:0 12px 32px rgba(0,0,0,0.45); }
  h1 { margin:0 0 8px 0; font-size:18px; }
  p { margin:0 0 14px 0; font-size:13px; color:#8b949e; line-height:1.5; }
  .meta { background:#0d1117; border:1px solid #30363d; border-radius:8px; padding:10px 12px; font-size:12px; margin-bottom:16px; }
  .meta div { margin:4px 0; word-break:break-all; }
  .err { background:rgba(248,81,73,0.12); border:1px solid rgba(248,81,73,0.45); color:#ff7b72; border-radius:8px; padding:9px 12px; font-size:12px; margin-bottom:14px; }
  label { display:block; font-size:12px; font-weight:600; margin-bottom:6px; }
  input[type="password"] { width:100%; box-sizing:border-box; padding:10px 12px; border-radius:8px; border:1px solid #30363d; background:#0d1117; color:#e6edf3; font-size:14px; margin-bottom:16px; }
  input[type="password"]:focus { outline:none; border-color:#58a6ff; }
  .actions { display:flex; gap:10px; }
  button { flex:1; padding:10px 14px; border-radius:8px; border:1px solid #30363d; font-size:13px; font-weight:600; cursor:pointer; }
  .approve { background:#238636; border-color:#2ea043; color:#fff; }
  .approve:hover { background:#2ea043; }
  .deny { background:#21262d; color:#c9d1d9; }
  .deny:hover { border-color:#f85149; color:#ff7b72; }
</style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(serviceName)}</h1>
    <p>检测到远程客户端请求接入你的本机 MCP 服务，请输入你本机 <code>mcp-oauth-passphrase.txt</code> 中的授权口令以批准。</p>
    <div class="meta">
      <div><strong>请求客户端：</strong>${escapeHtml(pending.clientName || pending.clientId)}</div>
      <div><strong>权限范围：</strong>${escapeHtml(pending.scope || "mcp:tools")}</div>
    </div>
    ${errorMsg ? `<div class="err">${escapeHtml(errorMsg)}</div>` : ""}
    <form method="post" action="/oauth/authorize">
      <input type="hidden" name="req_id" value="${escapeHtml(pending.reqId)}" />
      <label for="passphrase">本机授权口令</label>
      <input id="passphrase" name="passphrase" type="password" autocomplete="current-password" placeholder="输入本机授权口令" autofocus required />
      <div class="actions">
        <button class="approve" type="submit" name="action" value="approve">批准授权</button>
        <button class="deny" type="submit" name="action" value="deny" formnovalidate>拒绝</button>
      </div>
    </form>
  </div>
</body>
</html>`;
  }

  function renderErrorHtml(msg) {
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="UTF-8" /><title>授权失败</title>
<style>body{margin:0;padding:40px;background:#0d1117;color:#e6edf3;font-family:system-ui,sans-serif;text-align:center}.box{max-width:420px;margin:60px auto;padding:24px;background:#161b22;border:1px solid #30363d;border-radius:12px}h2{color:#ff7b72;margin-top:0}</style>
</head><body><div class="box"><h2>授权未完成</h2><p>${escapeHtml(msg)}</p></div></body></html>`;
  }

  function isValidBearerToken(authHeader) {
    if (!authHeader || typeof authHeader !== "string") return false;
    const m = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!m) return false;
    const rawToken = m[1].trim();
    if (!rawToken) return false;
    const hash = sha256Hex(rawToken);
    const rec = store.accessTokens[hash];
    if (!rec) return false;
    if (rec.exp <= Math.floor(Date.now() / 1000)) {
      delete store.accessTokens[hash];
      saveStore();
      return false;
    }
    return true;
  }

  function sendUnauthorized(res) {
    res.writeHead(401, {
      "Content-Type": "application/json; charset=utf-8",
      "WWW-Authenticate": `Bearer resource_metadata="${prmUrl}", scope="mcp:tools"`,
    });
    res.end(JSON.stringify({ error: "unauthorized", error_description: "OAuth 2.1 Bearer token required" }));
  }

  async function handleOAuthRoute(req, res, url) {
    if (!enabled) return false;

    const p = url.pathname;

    // 1. RFC 9728 Protected Resource Metadata
    if (
      req.method === "GET" &&
      (p === "/.well-known/oauth-protected-resource" ||
        p === `/.well-known/oauth-protected-resource${secretPath}`)
    ) {
      sendJson(res, 200, {
        resource: resourceUrl,
        authorization_servers: [origin],
        bearer_methods_supported: ["header"],
        scopes_supported: ["mcp:tools"],
      });
      return true;
    }

    // 2. RFC 8414 Authorization Server Metadata
    if (req.method === "GET" && p === "/.well-known/oauth-authorization-server") {
      sendJson(res, 200, {
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        registration_endpoint: `${origin}/oauth/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
        code_challenge_methods_supported: ["S256"],
        scopes_supported: ["mcp:tools"],
      });
      return true;
    }

    // 3. RFC 7591 Dynamic Client Registration
    if (req.method === "POST" && p === "/oauth/register") {
      let body;
      try {
        body = JSON.parse(await readBody(req, 32768));
      } catch {
        sendJson(res, 400, { error: "invalid_client_metadata", error_description: "Invalid JSON" });
        return true;
      }
      const redirectUris = Array.isArray(body?.redirect_uris)
        ? body.redirect_uris.filter((u) => typeof u === "string" && /^https?:\/\//i.test(u))
        : [];
      if (redirectUris.length === 0) {
        sendJson(res, 400, { error: "invalid_redirect_uri", error_description: "redirect_uris required" });
        return true;
      }
      const clientId = `mcp-${base64Url(crypto.randomBytes(16))}`;
      const authMethod = body.token_endpoint_auth_method || "none";
      const clientSecret =
        authMethod === "none" ? undefined : base64Url(crypto.randomBytes(24));
      const clientRecord = {
        client_id: clientId,
        ...(clientSecret ? { client_secret: clientSecret } : {}),
        client_name: String(body.client_name || "MCP Client").slice(0, 120),
        redirect_uris: redirectUris,
        token_endpoint_auth_method: authMethod,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        created_at: Math.floor(Date.now() / 1000),
      };
      store.clients[clientId] = clientRecord;
      saveStore();
      sendJson(res, 201, clientRecord);
      return true;
    }

    // 4. Authorization Endpoint (GET)
    if (req.method === "GET" && p === "/oauth/authorize") {
      const responseType = url.searchParams.get("response_type");
      const clientId = url.searchParams.get("client_id") || "";
      const redirectUri = url.searchParams.get("redirect_uri") || "";
      const codeChallenge = url.searchParams.get("code_challenge") || "";
      const codeChallengeMethod = url.searchParams.get("code_challenge_method") || "S256";
      const state = url.searchParams.get("state") || "";
      const scope = url.searchParams.get("scope") || "mcp:tools";
      const resource = url.searchParams.get("resource") || resourceUrl;

      if (responseType !== "code") {
        sendHtml(res, 400, renderErrorHtml("不支持的 response_type。"));
        return true;
      }
      const client = store.clients[clientId];
      if (!client || !Array.isArray(client.redirect_uris) || !client.redirect_uris.includes(redirectUri)) {
        sendHtml(res, 400, renderErrorHtml("未注册的 client_id 或不匹配的 redirect_uri。"));
        return true;
      }
      if (!codeChallenge || codeChallengeMethod !== "S256") {
        sendHtml(res, 400, renderErrorHtml("必须使用 PKCE S256。"));
        return true;
      }

      const now = Math.floor(Date.now() / 1000);
      for (const [k, v] of pendingMap.entries()) {
        if (v.exp <= now) pendingMap.delete(k);
      }

      const reqId = base64Url(crypto.randomBytes(24));
      const pending = {
        reqId,
        clientId,
        clientName: client.client_name,
        redirectUri,
        codeChallenge,
        state,
        scope,
        resource,
        attempts: 0,
        exp: now + PENDING_TTL_SEC,
      };
      pendingMap.set(reqId, pending);
      sendHtml(res, 200, renderConsentHtml(pending));
      return true;
    }

    // 5. Authorization Endpoint (POST)
    if (req.method === "POST" && p === "/oauth/authorize") {
      let form;
      try {
        const raw = await readBody(req, 16384);
        form = new URLSearchParams(raw);
      } catch {
        sendHtml(res, 400, renderErrorHtml("无效的表单请求。"));
        return true;
      }
      const reqId = form.get("req_id") || "";
      const action = form.get("action") || "approve";
      const submittedPass = (form.get("passphrase") || "").trim();
      const pending = pendingMap.get(reqId);
      const now = Math.floor(Date.now() / 1000);

      if (!pending || pending.exp <= now) {
        pendingMap.delete(reqId);
        sendHtml(res, 400, renderErrorHtml("授权请求不存在或已过期，请重新发起连接。"));
        return true;
      }

      if (action === "deny") {
        pendingMap.delete(reqId);
        const target = appendQueryParams(pending.redirectUri, {
          error: "access_denied",
          state: pending.state,
          iss: origin,
        });
        res.writeHead(302, { Location: target });
        res.end();
        return true;
      }

      const expectedPass = readPassphrase();
      pending.attempts += 1;
      if (!expectedPass || !timingSafeEqualStr(submittedPass, expectedPass)) {
        if (pending.attempts >= MAX_ATTEMPTS) {
          pendingMap.delete(reqId);
          sendHtml(res, 403, renderErrorHtml("本机授权口令错误次数过多，本次请求已作废。"));
          return true;
        }
        sendHtml(
          res,
          400,
          renderConsentHtml(
            pending,
            `口令不匹配，请核对本机 mcp-oauth-passphrase.txt（剩余 ${MAX_ATTEMPTS - pending.attempts} 次机会）。`
          )
        );
        return true;
      }

      pendingMap.delete(reqId);
      const code = base64Url(crypto.randomBytes(32));
      codeMap.set(code, {
        clientId: pending.clientId,
        redirectUri: pending.redirectUri,
        codeChallenge: pending.codeChallenge,
        scope: pending.scope,
        resource: pending.resource,
        exp: now + AUTH_CODE_TTL_SEC,
      });

      const target = appendQueryParams(pending.redirectUri, {
        code,
        state: pending.state,
        iss: origin,
      });
      res.writeHead(302, { Location: target });
      res.end();
      return true;
    }

    // 6. Token Endpoint (POST)
    if (req.method === "POST" && p === "/oauth/token") {
      let form;
      try {
        const raw = await readBody(req, 32768);
        form = new URLSearchParams(raw);
      } catch {
        sendJson(res, 400, { error: "invalid_request" });
        return true;
      }

      let clientId = form.get("client_id") || "";
      let clientSecret = form.get("client_secret") || "";
      const authHeader = req.headers["authorization"] || "";
      if (authHeader.startsWith("Basic ")) {
        try {
          const decoded = Buffer.from(authHeader.slice(6).trim(), "base64").toString("utf8");
          const idx = decoded.indexOf(":");
          if (idx > 0) {
            clientId = clientId || decodeURIComponent(decoded.slice(0, idx));
            clientSecret = clientSecret || decodeURIComponent(decoded.slice(idx + 1));
          }
        } catch {}
      }

      const grantType = form.get("grant_type") || "";
      const now = Math.floor(Date.now() / 1000);

      if (grantType === "authorization_code") {
        const code = form.get("code") || "";
        const redirectUri = form.get("redirect_uri") || "";
        const codeVerifier = form.get("code_verifier") || "";
        const rec = codeMap.get(code);
        codeMap.delete(code);

        if (!rec || rec.exp <= now) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "Code invalid or expired" });
          return true;
        }
        if (rec.clientId !== clientId || rec.redirectUri !== redirectUri) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "Client or redirect_uri mismatch" });
          return true;
        }
        const client = store.clients[clientId];
        if (client?.client_secret && !timingSafeEqualStr(clientSecret, client.client_secret)) {
          sendJson(res, 401, { error: "invalid_client" });
          return true;
        }
        const computedChallenge = base64Url(crypto.createHash("sha256").update(codeVerifier).digest());
        if (!codeVerifier || !timingSafeEqualStr(computedChallenge, rec.codeChallenge)) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "PKCE verification failed" });
          return true;
        }

        const accessToken = base64Url(crypto.randomBytes(32));
        const refreshToken = base64Url(crypto.randomBytes(32));
        store.accessTokens[sha256Hex(accessToken)] = {
          clientId,
          scope: rec.scope,
          exp: now + ACCESS_TOKEN_TTL_SEC,
        };
        store.refreshTokens[sha256Hex(refreshToken)] = {
          clientId,
          scope: rec.scope,
          exp: now + REFRESH_TOKEN_TTL_SEC,
        };
        saveStore();

        sendJson(res, 200, {
          access_token: accessToken,
          token_type: "Bearer",
          expires_in: ACCESS_TOKEN_TTL_SEC,
          refresh_token: refreshToken,
          scope: rec.scope,
        });
        return true;
      }

      if (grantType === "refresh_token") {
        const refreshToken = form.get("refresh_token") || "";
        const oldHash = sha256Hex(refreshToken);
        const rec = store.refreshTokens[oldHash];
        if (!rec || rec.exp <= now) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "Refresh token invalid or expired" });
          return true;
        }
        if (clientId && rec.clientId !== clientId) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "Client mismatch" });
          return true;
        }
        const client = store.clients[rec.clientId];
        if (client?.client_secret && !timingSafeEqualStr(clientSecret, client.client_secret)) {
          sendJson(res, 401, { error: "invalid_client" });
          return true;
        }

        delete store.refreshTokens[oldHash];
        const newAccess = base64Url(crypto.randomBytes(32));
        const newRefresh = base64Url(crypto.randomBytes(32));
        store.accessTokens[sha256Hex(newAccess)] = {
          clientId: rec.clientId,
          scope: rec.scope,
          exp: now + ACCESS_TOKEN_TTL_SEC,
        };
        store.refreshTokens[sha256Hex(newRefresh)] = {
          clientId: rec.clientId,
          scope: rec.scope,
          exp: now + REFRESH_TOKEN_TTL_SEC,
        };
        saveStore();

        sendJson(res, 200, {
          access_token: newAccess,
          token_type: "Bearer",
          expires_in: ACCESS_TOKEN_TTL_SEC,
          refresh_token: newRefresh,
          scope: rec.scope,
        });
        return true;
      }

      sendJson(res, 400, { error: "unsupported_grant_type" });
      return true;
    }

    return false;
  }

  return {
    enabled,
    handleOAuthRoute,
    isValidBearerToken,
    sendUnauthorized,
  };
}
