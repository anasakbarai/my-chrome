// Registers the MCP server, skill and always-on rule for Gemini / Antigravity.
import fs from "node:fs";
import path from "node:path";
import {
  GEMINI_MCP_CONFIG, GEMINI_RULE, GEMINI_SKILL, MCP_ENTRY, ROOT, readJson, writeWithBackup,
} from "./lib.js";

const cfg = readJson(GEMINI_MCP_CONFIG) || {};
if (!cfg.mcpServers || typeof cfg.mcpServers !== "object") cfg.mcpServers = {};
cfg.mcpServers["antigravity-chrome"] = { command: "node", args: [MCP_ENTRY] };

const asset = (name) => fs.readFileSync(path.join(ROOT, "gemini", name), "utf8");
const report = (label, file, content) =>
  console.log(`[antigravity] ${label}: ${writeWithBackup(file, content)} - ${file}`);

report("MCP config", GEMINI_MCP_CONFIG, JSON.stringify(cfg, null, 2) + "\n");
report("Skill", GEMINI_SKILL, asset("SKILL.md"));
report("Rule", GEMINI_RULE, asset("rule.md"));
