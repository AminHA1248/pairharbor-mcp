#!/usr/bin/env node
// Builds the Claude Desktop bundle: public/downloads/pairharbor-mcp.mcpb.
//
// An MCP Bundle (.mcpb) is a zip of a local MCP server plus a manifest.
// Claude Desktop installs it with one click, asks for the token through
// its own settings dialog (declared below as a sensitive user_config
// field, so it lands in the OS keychain, never in a file), and runs the
// bundled server with the Node it ships. Nothing here is hosted: the
// server runs on the user's machine and only calls pairharbor.com.
//
// The bundle is generated at deploy time (root `vercel-build`) and locally
// with `npm run build:mcpb`; the output folder is git-ignored. It stages a
// minimal package (server.mjs + its two runtime dependencies, without the
// planner's Anthropic SDK), installs that, asks the staged server for its
// tool list so the install dialog can show it, writes the manifest,
// validates it, and packs.

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { packExtension, validateManifest } from "@anthropic-ai/mcpb";

const here = path.dirname(fileURLToPath(import.meta.url));
const MCP = path.resolve(here, "..");
const ROOT = path.resolve(MCP, "..");
const STAGING = path.join(MCP, ".mcpb-build");
const OUT_DIR = path.join(ROOT, "public", "downloads");
const OUT = path.join(OUT_DIR, "pairharbor-mcp.mcpb");

const pkg = JSON.parse(readFileSync(path.join(MCP, "package.json"), "utf8"));
const runtimeDeps = ["@modelcontextprotocol/sdk", "zod"];

// ---- 1. Stage the server with only what it needs at runtime. ----
rmSync(STAGING, { recursive: true, force: true });
mkdirSync(STAGING, { recursive: true });
cpSync(path.join(MCP, "server.mjs"), path.join(STAGING, "server.mjs"));
cpSync(path.join(MCP, "tools.mjs"), path.join(STAGING, "tools.mjs"));
cpSync(path.join(MCP, "LICENSE"), path.join(STAGING, "LICENSE"));
cpSync(path.join(MCP, "icon.png"), path.join(STAGING, "icon.png"));
writeFileSync(
  path.join(STAGING, "package.json"),
  JSON.stringify(
    {
      name: pkg.name,
      version: pkg.version,
      description: pkg.description,
      license: pkg.license,
      type: "module",
      private: true,
      dependencies: Object.fromEntries(runtimeDeps.map((d) => [d, pkg.dependencies[d]])),
    },
    null,
    2
  ) + "\n"
);
console.log(`mcpb: installing ${runtimeDeps.join(", ")} into ${path.relative(ROOT, STAGING)}`);
execFileSync("npm", ["install", "--omit=dev", "--no-audit", "--no-fund", "--no-package-lock", "--loglevel=error"], {
  cwd: STAGING,
  stdio: "inherit",
  shell: process.platform === "win32",
});

// ---- 2. Ask the staged server for its tools (name + description). ----
const requireStaged = createRequire(path.join(STAGING, "package.json"));
const { Client } = requireStaged("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = requireStaged("@modelcontextprotocol/sdk/client/stdio.js");
const client = new Client({ name: "mcpb-build", version: pkg.version });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [path.join(STAGING, "server.mjs")],
    // The server only checks that a token is present at startup; no call
    // is made with this placeholder.
    env: { ...process.env, PAIRHARBOR_TOKEN: "ph_build_placeholder" },
  })
);
const tools = (await client.listTools()).tools.map((t) => ({ name: t.name, description: t.description }));
await client.close();
if (tools.length === 0) throw new Error("mcpb: the staged server exposed no tools");
console.log(`mcpb: ${tools.length} tools listed`);

// ---- 3. Manifest (spec 0.2: the widest Claude Desktop compatibility). ----
const manifest = {
  manifest_version: "0.2",
  name: pkg.name,
  display_name: "PairHarbor",
  version: pkg.version,
  description: "Your PairHarbor skill cloud, workspaces, projects and tasks as tools in Claude.",
  long_description: [
    "Read and update your skill cloud, list your workspaces and their projects, and work with tasks and agent workers, all from Claude Desktop.",
    "",
    "The server runs on this computer and talks only to pairharbor.com with the API token you enter below. Create a personal token at pairharbor.com under Settings, API tokens. A token minted for an agent on a workspace's Members page makes Claude act as that agent instead.",
    "",
    "Every action goes through the public v1 API, so the same privacy filters, membership gates and daily write limits apply as on the website.",
  ].join("\n"),
  author: { name: "PairHarbor", url: "https://pairharbor.com" },
  homepage: "https://pairharbor.com",
  documentation: "https://pairharbor.com/docs#mcp",
  support: "https://pairharbor.com/docs",
  icon: "icon.png",
  server: {
    type: "node",
    entry_point: "server.mjs",
    mcp_config: {
      command: "node",
      args: ["${__dirname}/server.mjs"],
      env: { PAIRHARBOR_TOKEN: "${user_config.token}" },
    },
  },
  tools,
  tools_generated: false,
  keywords: pkg.keywords,
  license: pkg.license,
  privacy_policies: ["https://pairharbor.com/privacy"],
  compatibility: {
    platforms: ["darwin", "win32", "linux"],
    runtimes: { node: ">=18.0.0" },
  },
  user_config: {
    token: {
      type: "string",
      title: "PairHarbor API token",
      description:
        "Your ph_ token from pairharbor.com (Settings, API tokens), or an agent's token from a workspace's Members page. Claude Desktop stores it securely and sends it only to pairharbor.com.",
      sensitive: true,
      required: true,
    },
  },
};
const manifestPath = path.join(STAGING, "manifest.json");
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
if (!validateManifest(manifestPath)) throw new Error("mcpb: manifest failed validation");

// ---- 4. Pack. ----
mkdirSync(OUT_DIR, { recursive: true });
if (existsSync(OUT)) rmSync(OUT);
const ok = await packExtension({ extensionPath: STAGING, outputPath: OUT, silent: true });
if (!ok || !existsSync(OUT)) throw new Error("mcpb: pack failed");
const size = statSync(OUT).size;
writeFileSync(
  path.join(OUT_DIR, "pairharbor-mcp.json"),
  JSON.stringify({ version: pkg.version, size, tools: tools.length, builtAt: new Date().toISOString() }, null, 2) + "\n"
);
console.log(`mcpb: wrote ${path.relative(ROOT, OUT)} (${pkg.version}, ${(size / 1024 / 1024).toFixed(1)} MB)`);
