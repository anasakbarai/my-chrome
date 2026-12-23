import { spawn } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { HUB_HOST, HUB_PORT, getOrCreateToken } from "../bridge/config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HUB_ENTRY = path.resolve(__dirname, "../bridge/hub.js");

export class BridgeClient {
  constructor({ clientName } = {}) {
    this.token = getOrCreateToken();
    this.clientName = clientName || process.env.AGY_CLIENT_NAME || null;
    this.idleTimer = null;
    this.heartbeatTimer = null;
    this.lastPongAt = 0;
    this.ws = null;
    this.connectPromise = null;
    this.ensureHubPromise = null;
    /** @type {Map<string, { resolve: Function, reject: Function, timer: NodeJS.Timeout }>} */
    this.pending = new Map();
  }

  async checkHealth(timeoutMs = 500) {
    try {
      const res = await fetch(`http://${HUB_HOST}:${HUB_PORT}/health`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  async ensureHubRunning() {
    const healthy = await this.checkHealth(400);
    if (healthy?.ok) return healthy;

    if (this.ensureHubPromise) {
      return this.ensureHubPromise;
    }

    this.ensureHubPromise = (async () => {
      try {
        const child = spawn(process.execPath, [HUB_ENTRY], {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
          env: { ...process.env },
        });
        child.unref();

        const deadline = Date.now() + 4000;
        while (Date.now() < deadline) {
          const status = await this.checkHealth(300);
          if (status?.ok) return status;
          await new Promise((r) => setTimeout(r, 100));
        }
        throw new Error(`Timed out waiting for bridge hub on ${HUB_HOST}:${HUB_PORT}`);
      } finally {
        this.ensureHubPromise = null;
      }
    })();

    return this.ensureHubPromise;
  }

  async connect() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return this.ws;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.connectPromise = (async () => {
      await this.ensureHubRunning();

      return await new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://${HUB_HOST}:${HUB_PORT}/ws?role=mcp`, {
          headers: {
            "x-agy-token": this.token,
            "x-agy-client": this.clientName || "unknown",
          },
          maxPayload: 64 * 1024 * 1024,
        });

        ws.once("unexpected-response", (_req, res) => {
          clearTimeout(connectTimeout);
          const owner = decodeURIComponent(res.headers["x-agy-lock-owner"] || "another tool");
          reject(
            new Error(
              res.statusCode === 423
                ? `Chrome extension is busy: locked by "${owner}". Only one tool can control Chrome at a time.`
                : `Hub rejected connection (HTTP ${res.statusCode}).`
            )
          );
          try {
            ws.terminate();
          } catch {
            // ignore
          }
        });

        const connectTimeout = setTimeout(() => {
          try {
            ws.terminate();
          } catch {
            // ignore
          }
          reject(new Error("Timed out connecting to My Chrome hub"));
        }, 4000);

        ws.once("open", () => {
          clearTimeout(connectTimeout);
          this.ws = ws;
          this.lastPongAt = Date.now();
          this.startHeartbeat(ws);
          resolve(ws);
        });

        ws.on("pong", () => {
          this.lastPongAt = Date.now();
        });

        ws.once("error", (err) => {
          clearTimeout(connectTimeout);
          if (this.ws === ws) {
            this.stopHeartbeat();
            this.ws = null;
          }
          reject(err);
        });

        ws.on("message", (raw) => {
          this.lastPongAt = Date.now();
          let msg;
          try {
            msg = JSON.parse(raw.toString("utf8"));
          } catch {
            return;
          }
          if (msg.type === "ping") {
            if (ws.readyState === WebSocket.OPEN) {
              try {
                ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
              } catch {
                // ignore
              }
            }
            return;
          }
          if (msg.type === "pong") {
            return;
          }
          if (msg.type === "rpc_response" && msg.id) {
            const entry = this.pending.get(msg.id);
            if (!entry) return;
            clearTimeout(entry.timer);
            this.pending.delete(msg.id);
            if (msg.ok) {
              entry.resolve(msg.result);
            } else {
              const err = new Error(msg.error || "Unknown extension error");
              if (msg.errorData && typeof msg.errorData === "object") {
                err.structured = msg.errorData;
              }
              entry.reject(err);
            }
          }
        });

        ws.on("close", () => {
          if (this.ws === ws) {
            this.stopHeartbeat();
            this.ws = null;
          }
          for (const [id, entry] of this.pending.entries()) {
            clearTimeout(entry.timer);
            this.pending.delete(id);
            entry.reject(new Error("Connection to My Chrome hub closed."));
          }
        });
      });
    })();

    try {
      return await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  startHeartbeat(ws) {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) {
        this.stopHeartbeat();
        return;
      }
      if (this.lastPongAt && Date.now() - this.lastPongAt > 45000) {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        return;
      }
      try {
        ws.ping();
        ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
      } catch {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      }
    }, 18000);
    this.heartbeatTimer.unref?.();
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  // Release the single-owner lock quickly after inactivity (15s default) so local <-> remote tools hand off smoothly
  touchIdle() {
    clearTimeout(this.idleTimer);
    const idleMs = Number(process.env.AGY_LOCK_IDLE_MS) || 15000;
    this.idleTimer = setTimeout(() => {
      if (this.pending.size === 0) this.close();
      else this.touchIdle();
    }, idleMs);
    this.idleTimer.unref?.();
  }

  async call(tool, params = {}, timeoutMs) {
    const isRemote = this.clientName === "remote-tunnel";
    const defaultBudget = isRemote ? 17000 : 25000;
    const effectiveTimeout =
      typeof timeoutMs === "number" ? Math.max(800, timeoutMs) : defaultBudget;
    const overallDeadline = Date.now() + effectiveTimeout + 500;

    // Fast pre-flight check when socket isn't open yet: if hub is already up and Chrome
    // is offline (closed / Profile Picker, not mid-reconnect), fail immediately (<100ms)
    // without even acquiring a lock or waiting for WS handshakes!
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      const h = await this.checkHealth(300);
      if (h?.ok && !h.extensionConnected && !h.extensionReconnecting) {
        const structured = {
          ok: false,
          error: "EXTENSION_OFFLINE",
          retryable: false,
          message: "Chrome extension is not connected (Chrome may be closed or on Profile Picker).",
        };
        const err = new Error(structured.message);
        err.structured = structured;
        throw err;
      }
    }

    let ws = await this.connect();
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      this.close();
      ws = await this.connect();
    }
    this.touchIdle();

    const sendOnSocket = (sock) => {
      const remaining = overallDeadline - Date.now();
      if (remaining <= 150) {
        return Promise.reject(new Error(`RPC timeout (${effectiveTimeout}ms) on tool "${tool}"`));
      }
      // Fresh request ID per send prevents pending-map ID collisions across reconnect retries!
      const id = crypto.randomUUID();
      const rpcBudget = Math.max(500, Math.min(effectiveTimeout, remaining - 100));
      const payload = JSON.stringify({
        type: "rpc_request",
        id,
        tool,
        params,
        timeoutMs: rpcBudget,
      });
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`RPC timeout (${effectiveTimeout}ms) on tool "${tool}"`));
        }, remaining);

        this.pending.set(id, { resolve, reject, timer });
        try {
          sock.send(payload);
        } catch (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    };

    try {
      return await sendOnSocket(ws);
    } catch (err) {
      // Only retry within the remaining overall budget so timeouts never stack past 20s!
      if (
        overallDeadline - Date.now() > 700 &&
        (!this.ws || this.ws.readyState !== WebSocket.OPEN)
      ) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/not open|closed|EPIPE|ECONNRESET/i.test(msg)) {
          this.close();
          const freshWs = await this.connect();
          return await sendOnSocket(freshWs);
        }
      }
      throw err;
    }
  }

  close() {
    this.stopHeartbeat();
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }
}
