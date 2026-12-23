import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { getOrCreateToken } from "../bridge/config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const TEST_PORT = 18999;

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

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
    await delay(80);
  }
  throw new Error(`Hub on port ${port} did not become healthy`);
}

async function expectWsRejected(url, headers = {}) {
  await new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once("open", () => {
      ws.close();
      reject(new Error(`Expected WebSocket connection to ${url} to be rejected`));
    });
    ws.once("unexpected-response", (_req, res) => {
      assert.equal(res.statusCode, 403);
      resolve();
    });
    ws.once("error", () => resolve());
  });
}

async function main() {
  const token = getOrCreateToken();
  const env = {
    ...process.env,
    AGY_CHROME_PORT: String(TEST_PORT),
    AGY_MCP_HTTP_PORT: String(TEST_PORT - 1),
    AGY_DISABLE_AUTO_TUNNEL: "1",
    AGY_ALLOW_TEST_EXTENSION: "1",
  };

  // 1. Validate manifest.json & referenced files
  const manifestPath = path.join(ROOT, "extension", "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  assert.equal(manifest.manifest_version, 3);
  for (const iconPath of Object.values(manifest.icons)) {
    assert.ok(fs.existsSync(path.join(ROOT, "extension", iconPath)), `Missing icon: ${iconPath}`);
  }
  assert.ok(
    fs.existsSync(path.join(ROOT, "extension", manifest.background.service_worker)),
    "Missing background.js"
  );
  assert.ok(
    fs.existsSync(path.join(ROOT, "extension", manifest.side_panel.default_path)),
    "Missing sidepanel.html"
  );
  for (const cs of manifest.content_scripts) {
    for (const file of cs.js) {
      assert.ok(fs.existsSync(path.join(ROOT, "extension", file)), `Missing content script: ${file}`);
    }
  }
  console.log("✓ Manifest & extension assets verified");

  // 2. Start isolated test hub
  const hubProc = spawn(process.execPath, [path.join(ROOT, "bridge", "hub.js")], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    const health = await waitForHealth(TEST_PORT);
    assert.equal(health.ok, true);
    assert.equal(health.extensionConnected, false);
    console.log("✓ Bridge hub healthy on test port", TEST_PORT);

    // 3. Security checks: reject bad extension origin & bad MCP token
    await expectWsRejected(`ws://127.0.0.1:${TEST_PORT}/ws?role=extension`, {
      Origin: "https://evil.example",
    });
    await expectWsRejected(`ws://127.0.0.1:${TEST_PORT}/ws?role=mcp`, {
      "x-agy-token": "wrong-token",
    });
    console.log("✓ Unauthorized WebSocket origin and token rejected with 403");

    // 4. Connect mock Chrome extension
    const seenClientIds = new Set();
    const extWs = new WebSocket(`ws://127.0.0.1:${TEST_PORT}/ws?role=extension`, {
      headers: { "x-agy-token": token },
    });
    await new Promise((resolve, reject) => {
      extWs.once("open", resolve);
      extWs.once("error", reject);
    });
    extWs.send(
      JSON.stringify({
        type: "extension_hello",
        version: "1.1.0",
        extensionId: "test-ext-id",
      })
    );

    extWs.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8"));
      if (msg.type !== "rpc_request") return;
      if (msg.clientId) seenClientIds.add(msg.clientId);

      if (msg.tool === "tabs_context") {
        extWs.send(
          JSON.stringify({
            type: "rpc_response",
            id: msg.id,
            ok: true,
            result: {
              paused: false,
              controlMode: "all",
              tabs: [{ tabId: 101, url: "https://mail.google.com" }],
            },
          })
        );
        return;
      }

      if (msg.tool === "tabs_create") {
        const count = msg.params.urls?.length || msg.params.count || 1;
        const tabIds = Array.from({ length: count }, (_, i) => 200 + i);
        extWs.send(
          JSON.stringify({
            type: "rpc_response",
            id: msg.id,
            ok: true,
            result: {
              tabId: tabIds[0],
              tabIds,
              agentGroupId: 99,
              ...(msg.params.find ? { matches: [{ ref: "ref_1", center: [500, 300] }] } : {}),
            },
          })
        );
        return;
      }

      if (msg.tool === "batch_actions") {
        extWs.send(
          JSON.stringify({
            type: "rpc_response",
            id: msg.id,
            ok: true,
            result: {
              ok: true,
              tabId: 301,
              count: msg.params.actions?.length || 0,
              openUrl: msg.params.openUrl || null,
              results: (msg.params.actions || []).map((a, i) => ({
                step: i,
                type: a.type,
                ok: true,
              })),
            },
          })
        );
        return;
      }

      if (msg.tool === "read_page") {
        setTimeout(() => {
          extWs.send(
            JSON.stringify({
              type: "rpc_response",
              id: msg.id,
              ok: true,
              result: {
                tabId: msg.params.tabId || 101,
                elementCount: 2,
                tree: '[ref_1] button "Compose" @80,140\n[ref_2] textbox "Search" @300,45',
              },
            })
          );
        }, 15);
        return;
      }

      if (msg.tool === "computer" && msg.params.action === "screenshot") {
        extWs.send(
          JSON.stringify({
            type: "rpc_response",
            id: msg.id,
            ok: true,
            result: {
              tabId: msg.params.tabId || 101,
              url: "https://example.com",
              mimeType: "image/png",
              clipped: Boolean(msg.params.ref || msg.params.region),
              clip: msg.params.region
                ? {
                    x: msg.params.region[0],
                    y: msg.params.region[1],
                    width: msg.params.region[2],
                    height: msg.params.region[3],
                  }
                : null,
              // 1x1 transparent PNG base64
              base64:
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
            },
          })
        );
        return;
      }

      extWs.send(
        JSON.stringify({
          type: "rpc_response",
          id: msg.id,
          ok: true,
          result: { ok: true, echoedTool: msg.tool, tabId: msg.params.tabId || 101 },
        })
      );
    });

    await delay(100);
    const health2 = await waitForHealth(TEST_PORT);
    assert.equal(health2.extensionConnected, true);

    // 5. Spawn TWO concurrent real MCP stdio servers from two different AI apps (both must work at the same time)
    const client1 = new Client({ name: "antigravity-app", version: "1.1.0" });
    const client2 = new Client({ name: "another-ai-app", version: "1.1.0" });

    const transport1 = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(ROOT, "mcp-server", "index.js")],
      env,
    });
    const transport2 = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(ROOT, "mcp-server", "index.js")],
      env,
    });

    await Promise.all([client1.connect(transport1), client2.connect(transport2)]);

    const listRes = await client1.listTools();
    assert.equal(listRes.tools.length, 17, "Expected 17 MCP tools");
    console.log("✓ 17 MCP tools registered and listed via real stdio MCP");

    // 6. Test parallel batch tab creation (10 tabs) + 1-shot batch_actions(openUrl) + simultaneous multi-client calls
    const batchStartedAt = Date.now();
    const [batchTabs, r1, r2, shotRes, oneShotRes] = await Promise.all([
      client1.callTool({ name: "tabs_create", arguments: { count: 10, url: "https://example.com" } }),
      client1.callTool({ name: "read_page", arguments: { tabId: 201 } }),
      client2.callTool({ name: "read_page", arguments: { tabId: 202 } }),
      client1.callTool({
        name: "computer",
        arguments: { tabId: 203, action: "screenshot", region: [0, 0, 400, 90] },
      }),
      client2.callTool({
        name: "batch_actions",
        arguments: {
          openUrl: "https://gemini.google.com/app",
          actions: [
            { type: "wait_for", selector: "[contenteditable='true']", timeoutMs: 5000 },
            { type: "type", selector: "[contenteditable='true']", text: "hello" },
            { type: "key", text: "Enter" },
            { type: "js", code: "(() => { return { ok: true }; })()" },
          ],
        },
      }),
    ]);

    const batchJson = JSON.parse(batchTabs.content[0].text);
    assert.equal(batchJson.tabIds.length, 10, "Expected 10 parallel tabs created");

    const r1Json = JSON.parse(r1.content[0].text);
    const r2Json = JSON.parse(r2.content[0].text);
    assert.equal(r1Json.tabId, 201);
    assert.equal(r2Json.tabId, 202);

    assert.equal(shotRes.content[0].type, "image", "Screenshot must return MCP image block");
    const shotMeta = JSON.parse(shotRes.content[1].text);
    assert.equal(shotMeta.clipped, true);
    assert.deepEqual(shotMeta.clip, { x: 0, y: 0, width: 400, height: 90 });

    const oneShotJson = JSON.parse(oneShotRes.content[0].text);
    assert.equal(oneShotJson.ok, true);
    assert.equal(oneShotJson.count, 4);

    const batchElapsedMs = Date.now() - batchStartedAt;
    assert.equal(seenClientIds.size, 2, "Hub must isolate distinct MCP clientIds");
    assert.ok(batchElapsedMs < 1500, `Expected parallel 5-call MCP batch under 1500ms, got ${batchElapsedMs}ms`);
    console.log(`✓ Concurrent multi-client + 10-tab batch + 1-shot batch_actions + cropped screenshot verified (${batchElapsedMs}ms)`);

    await Promise.all([client1.close(), client2.close()]);
    extWs.close();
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

  console.log("\nALL INTEGRATION TESTS PASSED.");
}

main().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
