import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  HUB_HOST,
  MCP_HTTP_PORT,
  STATE_DIR,
  TUNNEL_STATE_FILE,
  getOrCreateTunnelToken,
} from "../bridge/config.js";
import { startHttpMcpServer } from "../mcp-server/http-server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const LOCAL_CLOUDFLARED = path.join(ROOT, "bin", process.platform === "win32" ? "cloudflared.exe" : "cloudflared");

function resolveCloudflared() {
  if (fs.existsSync(LOCAL_CLOUDFLARED)) {
    return LOCAL_CLOUDFLARED;
  }
  return "cloudflared";
}

function writeTunnelState(state) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(TUNNEL_STATE_FILE, JSON.stringify(state, null, 2), "utf8");
}

async function main() {
  const port = MCP_HTTP_PORT;
  const token = getOrCreateTunnelToken();
  const requireAuth = !process.argv.includes("--no-auth") && process.env.AGY_TUNNEL_NO_AUTH !== "1";

  const server = await startHttpMcpServer({
    host: HUB_HOST,
    port,
    token,
    requireAuth,
  });

  console.log(`[tunnel] Local HTTP MCP server listening on http://${HUB_HOST}:${port}`);

  const cloudflaredBin = resolveCloudflared();
  const args = [
    "tunnel",
    "--url",
    `http://${HUB_HOST}:${port}`,
    "--protocol",
    "http2",
    "--no-autoupdate",
  ];

  const cf = spawn(cloudflaredBin, args, {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  let publicBaseUrl = null;
  const urlRegex = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;

  const handleChunk = (chunk) => {
    const text = chunk.toString("utf8");
    process.stderr.write(text);

    if (!publicBaseUrl) {
      const match = text.match(urlRegex);
      if (match) {
        publicBaseUrl = match[0];
        const mcpUrl = requireAuth
          ? `${publicBaseUrl}/t/${token}/mcp`
          : `${publicBaseUrl}/mcp`;
        const sseUrl = requireAuth
          ? `${publicBaseUrl}/t/${token}/sse`
          : `${publicBaseUrl}/sse`;
        const bearerMcpUrl = `${publicBaseUrl}/mcp`;

        const state = {
          ok: true,
          pid: process.pid,
          cloudflaredPid: cf.pid,
          localPort: port,
          publicBaseUrl,
          mcpUrl,
          bearerMcpUrl,
          sseUrl,
          healthUrl: `${publicBaseUrl}/health`,
          requireAuth,
          token: requireAuth ? token : null,
          startedAt: new Date().toISOString(),
        };
        writeTunnelState(state);

        console.log("\n============================================================");
        console.log("  My Chrome Cloudflare Tunnel is LIVE!");
        console.log("============================================================");
        console.log(`  MCP URL (paste into client):  ${mcpUrl}`);
        console.log(`  SSE URL (legacy clients):     ${sseUrl}`);
        console.log(`  Health check:                 ${publicBaseUrl}/health`);
        if (requireAuth) {
          console.log(`  Bearer header alternative:    ${bearerMcpUrl}`);
          console.log(`  Authorization header:         Bearer ${token}`);
        }
        console.log("============================================================\n");
      }
    }
  };

  cf.stdout.on("data", handleChunk);
  cf.stderr.on("data", handleChunk);

  cf.on("error", async (err) => {
    console.error(`[tunnel] Failed to start cloudflared (${cloudflaredBin}):`, err.message);
    await server.close();
    process.exit(1);
  });

  cf.on("exit", async (code) => {
    console.error(`[tunnel] cloudflared exited with code ${code}`);
    await server.close();
    process.exit(code ?? 0);
  });

  const shutdown = async () => {
    try {
      cf.kill();
    } catch {
      // ignore
    }
    await server.close();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("[tunnel] Fatal error:", err);
  process.exit(1);
});
