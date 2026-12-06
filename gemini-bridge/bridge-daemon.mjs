#!/usr/bin/env node
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { createMcpOAuth21, ensurePassphraseFile } from "./mcp-oauth21.mjs";

const ROOT = path.resolve(import.meta.dirname);
const CONFIG_PATH = path.join(ROOT, "config.json");
const LOG_FILE = path.join(ROOT, "bridge.log");
const DEFAULT_NETDISK_SCRIPT = path.resolve(ROOT, "..", "dist", "server.mjs");
const DEFAULT_DATA_DIR = path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "baidu-netdisk");

function writeLog(level, msg) {
  const line = `[${new Date().toISOString()}] [${level}] ${msg}\n`;
  try {
    fs.appendFileSync(LOG_FILE, line, "utf8");
  } catch {}
  try {
    if (level === "ERROR") console.error(line.trimEnd());
    else console.log(line.trimEnd());
  } catch {}
}

process.stdout?.on?.("error", () => {});
process.stderr?.on?.("error", () => {});

process.on("uncaughtException", (err) => {
  writeLog("ERROR", `Uncaught exception: ${err?.stack || err}`);
});

process.on("unhandledRejection", (reason) => {
  const msg = reason instanceof Error ? reason.stack || reason.message : String(reason);
  writeLog("ERROR", `Unhandled rejection: ${msg}`);
});

function loadOrCreateConfig() {
  if (fs.existsSync(CONFIG_PATH)) {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8").replace(/^\uFEFF/, ""));
  }
  const cfg = {
    host: "127.0.0.1",
    port: 28792,
    publicDomain: "",
    secretPath: `/mcp-${crypto.randomBytes(16).toString("hex")}`,
    oauthEnabled: true,
    requireBearerHeader: false,
    bearerToken: "",
    netdiskServerScript: "../dist/server.mjs",
    dataDir: "",
  };
  fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
  return cfg;
}

const cfg = loadOrCreateConfig();
const PORT = cfg.port || 28792;
const HOST = cfg.host || "127.0.0.1";
const SECRET_PATH = cfg.secretPath;
const BEARER_TOKEN = cfg.bearerToken || "";
const REQUIRE_BEARER = Boolean(cfg.requireBearerHeader && BEARER_TOKEN);
const NETDISK_SCRIPT = cfg.netdiskServerScript
  ? path.resolve(ROOT, cfg.netdiskServerScript)
  : DEFAULT_NETDISK_SCRIPT;
const DATA_DIR = cfg.dataDir && String(cfg.dataDir).trim() ? path.resolve(ROOT, cfg.dataDir) : DEFAULT_DATA_DIR;

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

let netdiskClient = null;
let netdiskConnected = false;
let connectPromise = null;

async function ensureNetdiskClient() {
  if (netdiskConnected && netdiskClient) return netdiskClient;
  if (connectPromise) return connectPromise;

  connectPromise = (async () => {
    const client = new Client(
      { name: "baidudesk-gemini-bridge", version: "1.0.0" },
      { capabilities: {} }
    );
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [NETDISK_SCRIPT, "--data-dir", DATA_DIR],
      env: { ...process.env },
    });
    transport.onclose = () => {
      netdiskConnected = false;
      netdiskClient = null;
      writeLog("WARN", "baidu-netdisk stdio process closed; will reconnect on next request.");
    };
    transport.onerror = (err) => {
      writeLog("ERROR", `baidu-netdisk stdio error: ${err?.message || err}`);
    };
    await client.connect(transport);
    netdiskClient = client;
    netdiskConnected = true;
    writeLog("INFO", "Connected to local baidu-netdisk stdio MCP server.");
    return client;
  })();

  try {
    return await connectPromise;
  } finally {
    connectPromise = null;
  }
}

function createBridgeMcpServer() {
  const server = new Server(
    { name: "baidu-netdisk", version: "1.0.0" },
    { capabilities: { tools: {}, resources: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async (req) => {
    const client = await ensureNetdiskClient();
    return await client.listTools(req.params);
  });

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const client = await ensureNetdiskClient();
    return await client.callTool(req.params, undefined, { timeout: 600_000 });
  });

  server.setRequestHandler(ListResourcesRequestSchema, async (req) => {
    const client = await ensureNetdiskClient();
    return await client.listResources(req.params);
  });

  server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
    const client = await ensureNetdiskClient();
    return await client.readResource(req.params);
  });

  return server;
}

const OAUTH_PASSPHRASE_FILE = path.join(ROOT, "mcp-oauth-passphrase.txt");
if (cfg.oauthEnabled) {
  ensurePassphraseFile(OAUTH_PASSPHRASE_FILE);
}
const netdiskOAuth = createMcpOAuth21({
  serviceName: "Baidu Netdisk MCP",
  publicDomain: cfg.publicDomain || "",
  secretPath: SECRET_PATH,
  storeFile: path.join(ROOT, "oauth-store.json"),
  passphraseFile: OAUTH_PASSPHRASE_FILE,
  enabled: Boolean(cfg.oauthEnabled),
});

const httpServer = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || HOST}`);

  if (url.pathname === "/health" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        service: "baidudesk-mcp-bridge",
        netdiskConnected,
      })
    );
    return;
  }

  if (await netdiskOAuth.handleOAuthRoute(req, res, url)) {
    return;
  }

  if (!timingSafeEqualStr(url.pathname, SECRET_PATH)) {
    res.writeHead(403, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Forbidden" }));
    return;
  }

  if (netdiskOAuth.enabled) {
    if (!netdiskOAuth.isValidBearerToken(req.headers["authorization"] || "")) {
      netdiskOAuth.sendUnauthorized(res);
      return;
    }
  } else if (REQUIRE_BEARER) {
    const auth = req.headers["authorization"] || "";
    if (!timingSafeEqualStr(auth, `Bearer ${BEARER_TOKEN}`)) {
      res.writeHead(401, {
        "Content-Type": "application/json",
        "WWW-Authenticate": "Bearer",
      });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }
  }

  if (req.method === "POST") {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid JSON" }));
      return;
    }

    const server = createBridgeMcpServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (err) {
      writeLog("ERROR", `HTTP MCP error: ${err?.message || err}`);
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err?.message || "Internal MCP bridge error" }));
      }
    }
    return;
  }

  res.writeHead(405, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Method Not Allowed (stateless Streamable HTTP MCP)" }));
});

function shutdown(sig) {
  writeLog("INFO", `Received ${sig}, shutting down...`);
  if (netdiskClient) {
    netdiskClient.close().catch(() => {});
  }
  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

httpServer.on("error", (err) => {
  writeLog("ERROR", `HTTP server error: ${err?.stack || err}`);
  process.exit(1);
});

httpServer.listen(PORT, HOST, async () => {
  writeLog("INFO", `Listening on http://${HOST}:${PORT} (oauthEnabled=${Boolean(cfg.oauthEnabled)})`);
  try {
    await ensureNetdiskClient();
  } catch (err) {
    writeLog("ERROR", `Initial connect warning: ${err?.message || err}`);
  }
});
