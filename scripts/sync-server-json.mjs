#!/usr/bin/env node
// Keeps server.json (the MCP Registry listing) and the Claude plugin
// (plugin/) in step with package.json.
//
//   node scripts/sync-server-json.mjs          write the version into both
//   node scripts/sync-server-json.mjs --check  exit 1 if anything is out of step
//
// `npm version` runs the first form through the "version" script, so a
// release bump updates every file. The publish workflow runs --check before
// anything is published: the registry refuses a listing whose name differs
// from the package's mcpName or whose version is not on npm.
//
// The plugin starts the server with `npx -y pairharbor-mcp@<exact version>`
// (Anthropic's plugin directory refuses an unpinned launcher), so each
// release moves that pin and raises the plugin's own patch version, which
// is what tells installed copies there is an update.

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MCP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(path.join(MCP, "package.json"), "utf8"));
const serverPath = path.join(MCP, "server.json");
const server = JSON.parse(readFileSync(serverPath, "utf8"));
const npmEntry = server.packages?.find((p) => p.registryType === "npm");

const pluginMcpPath = path.join(MCP, "plugin", ".mcp.json");
const pluginManifestPath = path.join(MCP, "plugin", ".claude-plugin", "plugin.json");
const pluginMcp = JSON.parse(readFileSync(pluginMcpPath, "utf8"));
const pluginManifest = JSON.parse(readFileSync(pluginManifestPath, "utf8"));
const launcherArgs = pluginMcp.mcpServers?.pairharbor?.args ?? [];
const pinAt = launcherArgs.findIndex((a) => a === pkg.name || a.startsWith(`${pkg.name}@`));
const pin = `${pkg.name}@${pkg.version}`;

const problems = [];
if (!npmEntry) problems.push("server.json has no npm package entry");
if (server.name !== pkg.mcpName) problems.push(`server.json name ${server.name} differs from package.json mcpName ${pkg.mcpName}`);
if (npmEntry && npmEntry.identifier !== pkg.name) problems.push(`server.json package ${npmEntry.identifier} differs from package.json name ${pkg.name}`);
if (pinAt < 0) problems.push(`plugin/.mcp.json does not start ${pkg.name} through its launcher args`);
if (server.description.length > 100) problems.push(`server.json description is ${server.description.length} characters; the registry allows 100`);

if (process.argv.includes("--check")) {
  if (server.version !== pkg.version) problems.push(`server.json version ${server.version} differs from package.json ${pkg.version}`);
  if (npmEntry && npmEntry.version !== pkg.version) problems.push(`server.json package version ${npmEntry.version} differs from package.json ${pkg.version}`);
  if (pinAt >= 0 && launcherArgs[pinAt] !== pin) problems.push(`plugin/.mcp.json runs ${launcherArgs[pinAt]}; package.json is at ${pkg.version}`);
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exit(1);
  }
  console.log(`server.json and the plugin match package.json (${pkg.mcpName} ${pkg.version})`);
} else {
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exit(1);
  }
  server.version = pkg.version;
  npmEntry.version = pkg.version;
  writeFileSync(serverPath, JSON.stringify(server, null, 2) + "\n");
  console.log(`server.json set to ${pkg.version}`);
  if (launcherArgs[pinAt] !== pin) {
    launcherArgs[pinAt] = pin;
    writeFileSync(pluginMcpPath, JSON.stringify(pluginMcp, null, 2) + "\n");
    const [major, minor, patch] = pluginManifest.version.split(".").map(Number);
    pluginManifest.version = `${major}.${minor}.${patch + 1}`;
    writeFileSync(pluginManifestPath, JSON.stringify(pluginManifest, null, 2) + "\n");
    console.log(`plugin pinned to ${pin}, plugin version ${pluginManifest.version}`);
  }
}
