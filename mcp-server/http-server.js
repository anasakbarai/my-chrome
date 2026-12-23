import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { HUB_HOST, HUB_PORT, MCP_HTTP_PORT, STATE_DIR, getOrCreateTunnelToken } from "../bridge/config.js";
import { BridgeClient } from "./bridge-client.js";
import {
  deriveBaseUrlFromHeaders,
  resolveScreenshotFile,
  runWithRequestContext,
} from "./screenshot-store.js";
import { createMcpServer } from "./tools.js";

function setCorsHeaders(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Accept, Authorization, x-agy-token, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID"
  );
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, MCP-Protocol-Version");
}

function sendJson(res, status, data) {
  setCorsHeaders(res);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req, maxBytes = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Extracts route and validates authentication token from:
 * - Path prefix: /t/<token>/mcp, /t/<token>/sse, /t/<token>/messages
 * - Query param: ?token=<token>
 * - Header: Authorization: Bearer <token> or x-agy-token: <token>
 */
function parseRequest(req, expectedToken, requireAuth) {
  const url = new URL(req.url || "/", `http://${HUB_HOST}:${MCP_HTTP_PORT}`);
  let pathname = url.pathname.replace(/\/+$/, "") || "/";
  let pathToken = null;
  let tokenPrefix = "";

  const match = pathname.match(/^\/t\/([^/]+)(\/.*)?$/);
  if (match) {
    pathToken = decodeURIComponent(match[1]);
    tokenPrefix = `/t/${match[1]}`;
    pathname = match[2] || "/mcp";
  }

  const queryToken = url.searchParams.get("token");
  const authHeader = req.headers.authorization || "";
  const bearerToken = authHeader.toLowerCase().startsWith("bearer ")
    ? authHeader.slice(7).trim()
    : null;
  const customHeaderToken =
    typeof req.headers["x-agy-token"] === "string" ? req.headers["x-agy-token"].trim() : null;

  const providedToken = pathToken || queryToken || bearerToken || customHeaderToken;
  const authorized = !requireAuth || safeEqual(providedToken || "", expectedToken);

  return { url, pathname, tokenPrefix, authorized };
}

function isInitializeBody(body) {
  if (!body) return false;
  if (Array.isArray(body)) {
    return body.some((msg) => msg && msg.method === "initialize");
  }
  return body.method === "initialize";
}

export async function startHttpMcpServer(options = {}) {
  const host = options.host || HUB_HOST;
  const port = Number(options.port || MCP_HTTP_PORT);
  const requireAuth = options.requireAuth ?? process.env.AGY_TUNNEL_NO_AUTH !== "1";
  const token = options.token || getOrCreateTunnelToken();

  // Fixed name: remote callers can't spoof the local tool's identity.
  const bridge = new BridgeClient({ clientName: "remote-tunnel" });
  const bridgeForSession = (sessionId) => ({
    clientName: bridge.clientName,
    call: (tool, params, timeoutMs) => bridge.call(tool, params, timeoutMs, sessionId),
  });

  /** @type {Map<string, { server: import("@modelcontextprotocol/sdk/server/index.js").Server, transport: StreamableHTTPServerTransport }>} */
  const streamableSessions = new Map();

  /** @type {Map<string, { server: import("@modelcontextprotocol/sdk/server/index.js").Server, transport: SSEServerTransport }>} */
  const sseSessions = new Map();

  const httpServer = http.createServer(async (req, res) => {
    setCorsHeaders(res);

    const reqStart = Date.now();
    let rpcLogTag = "";
    res.on("finish", () => {
      const safePath = (req.url || "/").replace(/\/t\/[^/?]+/, "/t/***").replace(/token=[^&]+/, "token=***");
      const tagPart = rpcLogTag ? ` rpc=${rpcLogTag}` : "";
      const line = `[mcp-http] ${new Date().toISOString()} ${req.method} ${safePath}${tagPart} -> ${res.statusCode} (${Date.now() - reqStart}ms) ct=${res.getHeader("content-type") || "-"} accept=${req.headers.accept || "-"} ua=${(req.headers["user-agent"] || "-").slice(0, 60)}`;
      console.log(line);
      fs.promises.appendFile(path.join(STATE_DIR, "http-mcp.log"), line + "\n").catch(() => {});
    });

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const { url, pathname, tokenPrefix, authorized } = parseRequest(req, token, requireAuth);

    // Public health check (no secrets exposed)
    if (req.method === "GET" && (pathname === "/health" || pathname === "/")) {
      const hubHealth = await bridge.checkHealth(600);
      sendJson(res, 200, {
        ok: true,
        service: "my-chrome-mcp-http",
        mcpPort: port,
        hubPort: HUB_PORT,
        extensionConnected: Boolean(hubHealth?.extensionConnected),
        activeStreamableSessions: streamableSessions.size,
        activeSseSessions: sseSessions.size,
      });
      return;
    }

    // Static captured screenshots route (/screenshots/:filename)
    if ((req.method === "GET" || req.method === "HEAD") && pathname.startsWith("/screenshots/")) {
      const filename = decodeURIComponent(pathname.slice("/screenshots/".length));
      const found = resolveScreenshotFile(filename);
      if (!found) {
        sendJson(res, 404, { ok: false, error: "Screenshot not found or expired" });
        return;
      }
      try {
        const stat = fs.statSync(found.filePath);
        res.writeHead(200, {
          "Content-Type": found.mimeType,
          "Content-Length": stat.size,
          "Cache-Control": "public, max-age=1800",
        });
        if (req.method === "HEAD") {
          res.end();
          return;
        }
        const stream = fs.createReadStream(found.filePath);
        stream.on("error", () => {
          if (!res.headersSent) {
            sendJson(res, 500, { ok: false, error: "Failed to read screenshot" });
          } else {
            res.destroy();
          }
        });
        stream.pipe(res);
        return;
      } catch {
        sendJson(res, 404, { ok: false, error: "Screenshot not found" });
        return;
      }
    }

    // No OAuth server — return 404 (not 401) for /.well-known/* discovery probes
    if (pathname.startsWith("/.well-known/")) {
      sendJson(res, 404, { ok: false, error: "Not found" });
      return;
    }

    if (!authorized) {
      sendJson(res, 401, {
        jsonrpc: "2.0",
        error: { code: -32001, message: "Unauthorized: missing or invalid tunnel token." },
        id: null,
      });
      return;
    }

    const requestBaseUrl = deriveBaseUrlFromHeaders(req.headers, port);

    // Streamable HTTP MCP endpoint (/mcp or /t/<token>/mcp)
    if (pathname === "/mcp") {
      try {
        const sessionId =
          typeof req.headers["mcp-session-id"] === "string"
            ? req.headers["mcp-session-id"]
            : undefined;

        if (req.method === "HEAD") {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end();
          return;
        }

        if (req.method === "POST") {
          const body = await readJsonBody(req);
          const rpcMethod = Array.isArray(body)
            ? body.map((m) => m?.method).join(",")
            : body?.method || "-";
          const toolName = !Array.isArray(body) && body?.method === "tools/call" ? body?.params?.name : "";
          rpcLogTag = toolName ? `${rpcMethod}:${toolName}` : rpcMethod;
          console.log(`[mcp-http] RPC method=${rpcLogTag} sid=${sessionId ? sessionId.slice(0, 8) : "none"}`);

          // Normalize Accept header so strict SDK checks don't 406 clients sending */* or application/json.
          // Always respond with direct application/json (enableJsonResponse: true) so Gemini & other
          // remote MCP clients cleanly parse initialize/tools/list/tools/call responses without SSE issues.
          const rawAccept = (req.headers.accept || "").toLowerCase();
          if (!rawAccept.includes("application/json") || !rawAccept.includes("text/event-stream")) {
            req.headers.accept = "application/json, text/event-stream";
          }

          if (sessionId && streamableSessions.has(sessionId)) {
            const entry = streamableSessions.get(sessionId);
            await runWithRequestContext({ baseUrl: requestBaseUrl }, () =>
              entry.transport.handleRequest(req, res, body)
            );
            return;
          }

          if (isInitializeBody(body)) {
            delete req.headers["mcp-session-id"];
            const newId = crypto.randomUUID();
            const server = createMcpServer(bridgeForSession(newId));
            const transport = new StreamableHTTPServerTransport({
              sessionIdGenerator: () => newId,
              enableJsonResponse: true,
              keepAliveMs: 8000,
              onsessioninitialized: (newSessionId) => {
                streamableSessions.set(newSessionId, { server, transport });
              },
            });
            transport.onclose = () => {
              if (transport.sessionId) {
                streamableSessions.delete(transport.sessionId);
              }
            };
            await server.connect(transport);
            await runWithRequestContext({ baseUrl: requestBaseUrl }, () =>
              transport.handleRequest(req, res, body)
            );
            return;
          }

          // Stateless fallback for clients without a session ID or with a stale session ID
          delete req.headers["mcp-session-id"];
          const server = createMcpServer(bridge);
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
            enableJsonResponse: true,
            keepAliveMs: 8000,
          });
          res.on("close", () => {
            transport.close().catch(() => {});
            server.close().catch(() => {});
          });
          await server.connect(transport);
          await runWithRequestContext({ baseUrl: requestBaseUrl }, () =>
            transport.handleRequest(req, res, body)
          );
          return;
        }

        if (req.method === "DELETE") {
          if (sessionId && streamableSessions.has(sessionId)) {
            const entry = streamableSessions.get(sessionId);
            streamableSessions.delete(sessionId);
            await entry.transport.close().catch(() => {});
            await entry.server.close().catch(() => {});
          }
          res.writeHead(204);
          res.end();
          return;
        }

        if (req.method === "GET") {
          if (!sessionId || !streamableSessions.has(sessionId)) {
            sendJson(res, 405, {
              jsonrpc: "2.0",
              error: { code: -32000, message: "Method Not Allowed without active Mcp-Session-Id." },
              id: null,
            });
            return;
          }
          const entry = streamableSessions.get(sessionId);
          await entry.transport.handleRequest(req, res);
          return;
        }

        sendJson(res, 405, { ok: false, error: "Method Not Allowed" });
        return;
      } catch (err) {
        if (!res.headersSent) {
          sendJson(res, 500, {
            jsonrpc: "2.0",
            error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
            id: null,
          });
        }
        return;
      }
    }

    // Legacy SSE MCP endpoint (/sse or /t/<token>/sse)
    if (pathname === "/sse" && req.method === "GET") {
      try {
        const messagesEndpoint = tokenPrefix
          ? `${tokenPrefix}/messages`
          : `/messages${url.searchParams.get("token") ? `?token=${encodeURIComponent(url.searchParams.get("token"))}` : ""}`;

        const server = createMcpServer(bridgeForSession(crypto.randomUUID()));
        const transport = new SSEServerTransport(messagesEndpoint, res);
        sseSessions.set(transport.sessionId, { server, transport });

        // Lightweight SSE keepalive comments so Serveo/Cloudflare proxies never drop idle streams with 502
        const sseHeartbeat = setInterval(() => {
          if (!res.writableEnded && !res.destroyed) {
            try {
              res.write(": keepalive\n\n");
            } catch {
              clearInterval(sseHeartbeat);
            }
          } else {
            clearInterval(sseHeartbeat);
          }
        }, 15000);
        sseHeartbeat.unref?.();

        res.on("close", () => {
          clearInterval(sseHeartbeat);
          sseSessions.delete(transport.sessionId);
          server.close().catch(() => {});
        });

        await server.connect(transport);
        return;
      } catch (err) {
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }
    }

    if (pathname === "/messages" && req.method === "POST") {
      const sessionId = url.searchParams.get("sessionId");
      if (!sessionId || !sseSessions.has(sessionId)) {
        sendJson(res, 404, { ok: false, error: "SSE session not found" });
        return;
      }
      try {
        const body = await readJsonBody(req);
        const entry = sseSessions.get(sessionId);
        await runWithRequestContext({ baseUrl: requestBaseUrl }, () =>
          entry.transport.handlePostMessage(req, res, body)
        );
        return;
      } catch (err) {
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }
    }

    sendJson(res, 404, { ok: false, error: "Not found" });
  });

  httpServer.on("connection", (socket) => {
    try {
      socket.setKeepAlive(true, 15000);
      socket.setNoDelay(true);
    } catch {
      // ignore
    }
  });
  httpServer.keepAliveTimeout = 75000;
  httpServer.headersTimeout = 76000;
  httpServer.requestTimeout = 120000;

  await new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });

  return {
    httpServer,
    bridge,
    host,
    port,
    token,
    requireAuth,
    async close() {
      for (const { transport, server } of streamableSessions.values()) {
        await transport.close().catch(() => {});
        await server.close().catch(() => {});
      }
      streamableSessions.clear();
      for (const { transport, server } of sseSessions.values()) {
        await transport.close().catch(() => {});
        await server.close().catch(() => {});
      }
      sseSessions.clear();
      bridge.close();
      httpServer.closeAllConnections?.();
      await new Promise((resolve) => httpServer.close(() => resolve()));
    },
  };
}

// Run directly when executed via `node mcp-server/http-server.js`
const isMain =
  process.argv[1] &&
  import.meta.url === new URL(`file:///${process.argv[1].replace(/\\/g, "/")}`).href;

if (isMain) {
  const instance = await startHttpMcpServer();
  console.log(
    `[my-chrome-http] Listening on http://${instance.host}:${instance.port}`
  );
  console.log(
    `[my-chrome-http] Local MCP URL: http://${instance.host}:${instance.port}/t/${instance.token}/mcp`
  );

  const shutdown = async () => {
    await instance.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
