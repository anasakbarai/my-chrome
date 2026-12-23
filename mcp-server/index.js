import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { BridgeClient } from "./bridge-client.js";
import { createMcpServer } from "./tools.js";

const bridge = new BridgeClient();
const server = createMcpServer(bridge);

// Ensure the background hub + tunnel auto-starts immediately.
bridge.ensureHubRunning().catch((err) => {
  console.error("[my-chrome] Hub auto-start deferred:", err?.message || err);
});

const transport = new StdioServerTransport();
await server.connect(transport);

// The AI app closed: drop the bridge socket, otherwise it would keep this process alive forever
process.stdin.once("end", () => {
  bridge.close();
  setTimeout(() => process.exit(0), 3000).unref();
});
