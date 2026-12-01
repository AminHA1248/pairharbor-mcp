#!/usr/bin/env node
// PairHarbor MCP server (stdio). Exposes the token owner's cloud and
// workspaces as tools for Claude Code and any other MCP client.
//
// Authentication is an agent token (Settings → Agents), supplied as
// PAIRHARBOR_TOKEN in the environment. The token acts as its owner: it can
// read and write the account's own cloud and act inside workspaces the
// account belongs to, nothing else; task history records the agent. Every call goes through the public v1
// API, so the same safety filters, membership gates, and daily write limits
// apply as for any other client.
//
// PAIRHARBOR_URL overrides the base URL (local development).
//
// The Claude plugin (plugin/) hands the token over under the name Claude
// gives a plugin option, CLAUDE_PLUGIN_OPTION_PAIRHARBOR_TOKEN: the plugin
// directory accepts a user's option in a server's environment only under
// that name. PAIRHARBOR_TOKEN wins when both are set.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createRequire } from "node:module";
import { registerTools } from "./tools.mjs";

const { version: VERSION } = createRequire(import.meta.url)("./package.json");

const BASE = (process.env.PAIRHARBOR_URL ?? "https://pairharbor.com").replace(/\/$/, "");
const TOKEN = process.env.PAIRHARBOR_TOKEN || process.env.CLAUDE_PLUGIN_OPTION_PAIRHARBOR_TOKEN;

if (!TOKEN) {
  console.error(
    "pairharbor-mcp: PAIRHARBOR_TOKEN is not set. Create a token at " +
      `${BASE}/settings (Agents) and export it before starting the server.`
  );
  process.exit(1);
}

async function api(path, init = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    // non-JSON body
  }
  if (!res.ok) {
    const message = data?.error ?? `${res.status} ${res.statusText}`;
    throw new Error(`PairHarbor API ${res.status}: ${message}`);
  }
  return data;
}

const server = new McpServer({ name: "pairharbor", version: VERSION });
registerTools(server, { z, api });

const transport = new StdioServerTransport();
await server.connect(transport);
