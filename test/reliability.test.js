import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { getOrCreateToken } from "../bridge/config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const TEST_PORT = 18998;

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForHealth(port, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(400),
      });
      if (res.ok) return await res.json();
    } catch {
      // retry
    }
    await delay(60);
  }
  throw new Error(`Hub on port ${port} did not become healthy`);
}

function connectMockExtension(port, token, { ackDelayMs = 0, batchWorkMs = 4000 } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?role=extension`, {
      headers: { "x-agy-token": token },
    });
    const stats = { acksSent: 0, requestsHandled: 0, disconnects: 0 };

    ws.once("open", () => {
      ws.send(
        JSON.stringify({
          type: "extension_hello",
          version: "1.2.1",
          extensionId: "test-reliability-ext",
          browser: "Chrome",
          supportsRpcAck: true,
        })
      );
      resolve({ ws, stats });
    });
    ws.once("error", reject);
    ws.on("close", () => {
      stats.disconnects++;
    });

    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8"));
      if (msg.type === "ping") {
        ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
        return;
      }
      if (msg.type !== "rpc_request") return;

      // Mirror extension/background.js: send immediate ACK synchronously before executing DOM/wait steps
      const sendAck = () => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "rpc_ack", id: msg.id, tool: msg.tool, ts: Date.now() }));
          stats.acksSent++;
        }
      };
      if (ackDelayMs > 0) setTimeout(sendAck, ackDelayMs);
      else sendAck();

      const workMs = msg.tool === "batch_actions" ? batchWorkMs : 40;
      setTimeout(() => {
        if (ws.readyState !== WebSocket.OPEN) return;
        stats.requestsHandled++;
        ws.send(
          JSON.stringify({
            type: "rpc_response",
            id: msg.id,
            ok: true,
            result: {
              ok: true,
              tool: msg.tool,
              tabId: msg.params?.tabId || 101,
              url: msg.params?.url || "https://example.com/",
              count: Array.isArray(msg.params?.actions) ? msg.params.actions.length : undefined,
            },
          })
        );
      }, workMs);
    });
  });
}

async function main() {
  const token = getOrCreateToken();
  const env = {
    ...process.env,
    AGY_CHROME_PORT: String(TEST_PORT),
    AGY_ALLOW_TEST_EXTENSION: "1",
    AGY_DISABLE_AUTO_TUNNEL: "1",
  };

  const hubProc = spawn(process.execPath, [path.join(ROOT, "bridge", "hub.js")], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const hubLogs = [];
  hubProc.stderr.on("data", (d) => hubLogs.push(d.toString("utf8")));

  const client = new Client({ name: "reliability-tester", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, "mcp-server", "index.js")],
    env,
  });

  try {
    const health = await waitForHealth(TEST_PORT);
    assert.equal(health.ok, true);
    assert.equal(health.extensionConnected, false);

    await client.connect(transport);

    // -----------------------------------------------------------------------
    // 1. Fail-fast test: Chrome closed / Profile Picker -> <1s EXTENSION_OFFLINE
    // -----------------------------------------------------------------------
    const tOfflineStart = Date.now();
    const offlineRes = await client.callTool({ name: "tabs_context", arguments: {} });
    const offlineElapsed = Date.now() - tOfflineStart;

    assert.equal(offlineRes.isError, true, "Expected isError=true when Chrome is closed");
    assert.ok(
      offlineElapsed < 1000,
      `Expected fail-fast <1000ms while Chrome closed, got ${offlineElapsed}ms`
    );
    const offlineJson = JSON.parse(offlineRes.content[0].text);
    assert.equal(offlineJson.ok, false);
    assert.equal(offlineJson.error, "EXTENSION_OFFLINE");
    assert.match(offlineJson.message, /Profile Picker|not connected/i);
    console.log(
      `✓ Test 1 PASS: tabs_context while Chrome closed failed fast in ${offlineElapsed}ms (${offlineJson.error})`
    );

    // -----------------------------------------------------------------------
    // 2. Immediate ACK + Sequential batch_actions (>3.5s) + navigate with 0 ACK drops
    // -----------------------------------------------------------------------
    const ext1 = await connectMockExtension(TEST_PORT, token, { ackDelayMs: 0, batchWorkMs: 4100 });
    await delay(80);

    const tSeqStart = Date.now();
    const b1 = await client.callTool({
      name: "batch_actions",
      arguments: {
        tabId: 101,
        actions: [
          { type: "wait", duration: 1 },
          { type: "left_click", selector: "#btn" },
        ],
      },
    });
    assert.ok(!b1.isError, `batch_actions #1 failed: ${b1.content?.[0]?.text}`);

    const n1 = await client.callTool({
      name: "navigate",
      arguments: { tabId: 101, url: "https://example.com" },
    });
    assert.ok(!n1.isError, `navigate #1 failed: ${n1.content?.[0]?.text}`);

    const b2 = await client.callTool({
      name: "batch_actions",
      arguments: {
        tabId: 101,
        actions: [{ type: "type", selector: "input", text: "hello" }],
      },
    });
    assert.ok(!b2.isError, `batch_actions #2 failed: ${b2.content?.[0]?.text}`);

    const n2 = await client.callTool({
      name: "navigate",
      arguments: { tabId: 101, url: "https://example.com/next" },
    });
    assert.ok(!n2.isError, `navigate #2 failed: ${n2.content?.[0]?.text}`);

    assert.equal(ext1.stats.acksSent, 4, "Expected immediate ACK for all 4 calls");
    assert.equal(ext1.stats.requestsHandled, 4, "Expected all 4 sequential calls handled");
    assert.equal(ext1.stats.disconnects, 0, "Expected 0 WebSocket drops during sequential calls");
    console.log(
      `✓ Test 2 PASS: Sequential batch_actions (4.1s) + navigate x2 completed in ${
        Date.now() - tSeqStart
      }ms with 0 ACK drops`
    );

    // -----------------------------------------------------------------------
    // 3a. Brief mid-session reconnect (<1.5s): call waits once and succeeds seamlessly
    // -----------------------------------------------------------------------
    ext1.ws.close();
    await delay(100);

    let ext2 = null;
    setTimeout(async () => {
      ext2 = await connectMockExtension(TEST_PORT, token, { ackDelayMs: 0, batchWorkMs: 200 });
    }, 350);

    const tGraceStart = Date.now();
    const graceRes = await client.callTool({
      name: "navigate",
      arguments: { tabId: 101, url: "https://example.com/after-reconnect" },
    });
    const graceElapsed = Date.now() - tGraceStart;
    assert.ok(!graceRes.isError, `Expected brief reconnect to succeed: ${graceRes.content?.[0]?.text}`);
    assert.ok(graceElapsed < 2000, `Expected reconnect recovery <2000ms, got ${graceElapsed}ms`);
    console.log(`✓ Test 3a PASS: Brief 350ms reconnect absorbed seamlessly in ${graceElapsed}ms`);

    // -----------------------------------------------------------------------
    // 3b. Reconnect grace exhausted (>1.5s): fast retryable structured error
    // -----------------------------------------------------------------------
    ext2.ws.close();
    await delay(100);

    const tTempStart = Date.now();
    const tempRes = await client.callTool({
      name: "navigate",
      arguments: { tabId: 101, url: "https://example.com/still-down" },
    });
    const tempElapsed = Date.now() - tTempStart;
    assert.equal(tempRes.isError, true);
    const tempJson = JSON.parse(tempRes.content[0].text);
    assert.equal(tempJson.error, "EXTENSION_TEMPORARILY_DISCONNECTED");
    assert.equal(tempJson.retryable, true);
    assert.ok(
      tempElapsed >= 1350 && tempElapsed < 2500,
      `Expected ~1.5s reconnect grace before retryable error, got ${tempElapsed}ms`
    );
    console.log(
      `✓ Test 3b PASS: Brief disconnect timed out cleanly in ${tempElapsed}ms (${tempJson.error}, retryable=true)`
    );

    await client.close();
    console.log("\nALL RELIABILITY TESTS PASSED.");
  } finally {
    // An MCP helper may have started a spare hub that takes over the port once the first one stops
    for (let i = 0; i < 4; i++) {
      await fetch(`http://127.0.0.1:${TEST_PORT}/shutdown`, {
        method: "POST",
        headers: { "x-agy-token": token },
      }).catch(() => {});
      await new Promise((r) => setTimeout(r, 400));
    }
    hubProc.kill();
  }
}

main().catch((err) => {
  console.error("RELIABILITY TEST FAILED:", err);
  process.exit(1);
});
