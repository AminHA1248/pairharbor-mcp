#!/usr/bin/env node
// pairharbor-worker (AMI-182): a loop that runs on one of your machines,
// pulls the tasks assigned to you, hands each to a handler, and reports
// the result back. It runs with one of your agent tokens, so everything
// it does is recorded under that agent's name.
//
//   PAIRHARBOR_TOKEN=ph_... pairharbor-worker --handler claude-code --once
//   PAIRHARBOR_TOKEN=ph_... pairharbor-worker --handler android-emulator --workspace Acme --claim
//
// Options
//   --handler <name|path>   built-in: echo, claude-code, android-emulator; or a path to your own module
//   --workspace <name|id>   limit to one workspace (required with --claim)
//   --claim                 also take OPEN, unassigned tasks in that workspace that the handler accepts
//   --interval <seconds>    fallback pass interval (default 60); between passes the worker
//                           long-polls for changes, so new work starts within a second
//   --once                  one pass, then exit
//   --max <n>               tasks per pass (default 1)
//   --dry-run               list what would be worked, change nothing
//   --workdir <dir>         scratch directory for handlers (default: OS temp)
//
// A handler is an ES module whose default export is
//   { name, description, accepts(task) -> boolean,
//     run({ task, workdir, log, exec, env }) -> { report, artifacts?, blocked? } }
// Throwing from run marks the task blocked with the error as the reason.

import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : fallback;
};
const has = (name) => args.includes(`--${name}`);
const handlerRef = flag("handler");
const workspaceRef = flag("workspace");
const claim = has("claim");
const once = has("once");
const dryRun = has("dry-run");
const interval = Math.max(15, Number(flag("interval", "60")) || 60);
const maxPerPass = Math.max(1, Number(flag("max", "1")) || 1);
const workdir = path.resolve(flag("workdir", path.join(os.tmpdir(), "pairharbor-worker")));

if (!handlerRef) {
  console.error("usage: pairharbor-worker --handler <echo|claude-code|android-emulator|path> [--workspace <name or id>] [--claim] [--interval 60] [--once] [--max 1] [--dry-run] [--workdir <dir>]");
  process.exit(2);
}
if (!process.env.PAIRHARBOR_TOKEN) {
  console.error("PAIRHARBOR_TOKEN is not set (mint one for an agent under Settings → Agents).");
  process.exit(2);
}
if (claim && !workspaceRef) {
  console.error("--claim needs --workspace <name or id>.");
  process.exit(2);
}
mkdirSync(workdir, { recursive: true });

const here = path.dirname(fileURLToPath(import.meta.url));
const stamp = () => new Date().toISOString().slice(11, 19);
const log = (...parts) => console.log(`[${stamp()}]`, ...parts);

// ---------- handler ----------
async function loadHandler(ref) {
  const builtin = path.join(here, "handlers", `${ref}.mjs`);
  const target = /^[a-z0-9-]+$/i.test(ref) ? builtin : path.resolve(ref);
  const mod = await import(pathToFileURL(target).href);
  const h = mod.default ?? mod;
  if (typeof h.run !== "function") throw new Error(`Handler ${ref} has no run()`);
  return { name: h.name ?? ref, description: h.description ?? "", accepts: h.accepts ?? (() => true), run: h.run };
}

// Run a command; resolves with code/stdout/stderr, never throws on non-zero.
function exec(command, cmdArgs = [], opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, cmdArgs, {
      cwd: opts.cwd,
      env: { ...process.env, ...(opts.env ?? {}) },
      shell: process.platform === "win32",
      windowsHide: true,
    });
    // stdout is text unless opts.binary (screenshots); both are capped.
    const out = [], err = [];
    let outBytes = 0;
    child.stdout.on("data", (d) => { if (outBytes < 50_000_000) { out.push(d); outBytes += d.length; } });
    child.stderr.on("data", (d) => { if (err.length < 2000) err.push(d); });
    const finish = (code, extra = "") => {
      if (timer) clearTimeout(timer);
      const raw = Buffer.concat(out);
      const stdout = opts.binary ? raw : raw.toString("utf8").slice(-200000);
      resolve({ code, stdout, stderr: Buffer.concat(err).toString("utf8").slice(-20000) + extra });
    };
    const timer = opts.timeout ? setTimeout(() => child.kill(), opts.timeout) : null;
    child.on("error", (e) => finish(-1, String(e)));
    child.on("close", (code) => finish(code ?? -1));
    if (opts.input) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

// ---------- PairHarbor, through the MCP server ----------
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(here, "..", "server.mjs")],
  env: { ...process.env },
});
const mcp = new Client({ name: "pairharbor-worker", version: "0.1.0" });
await mcp.connect(transport);
async function tool(name, input = {}) {
  const result = await mcp.callTool({ name, arguments: input });
  const text = result.content?.[0]?.text ?? "";
  if (result.isError) throw new Error(`${name}: ${text}`);
  try { return JSON.parse(text); } catch { return text; }
}

let stopping = false;
process.on("SIGINT", () => { stopping = true; log("stopping after the current task"); });
process.on("SIGTERM", () => { stopping = true; });

try {
  const handler = await loadHandler(handlerRef);
  const me = await tool("whoami");
  let workspaceId = null, workspaceName = null;
  if (workspaceRef) {
    const { workspaces } = await tool("list_workspaces");
    const ws = workspaces.find((w) => w.kind === "company" && (w.id === workspaceRef || w.name.toLowerCase() === workspaceRef.toLowerCase()));
    if (!ws) throw new Error(`No company workspace "${workspaceRef}". Yours: ${workspaces.filter((w) => w.kind === "company").map((w) => w.name).join(", ") || "none"}`);
    workspaceId = ws.id; workspaceName = ws.name;
  }
  log(`worker "${handler.name}" as ${me.displayName ?? me.ownerId}${me.agent ? ` via ${me.agent.name}` : ""}${workspaceName ? ` in ${workspaceName}` : ""}${dryRun ? " (dry run)" : ""}`);

  async function pass() {
    // Assigned, not yet started: the inbox proper.
    const { tasks: inbox } = await tool("list_my_tasks", { status: "claimed" });
    let candidates = inbox.filter((t) => (!workspaceId || t.orgId === workspaceId) && handler.accepts(t));
    // Optionally, open tasks nobody took.
    if (claim && candidates.length < maxPerPass) {
      const { tasks: open } = await tool("list_workspace_tasks", { workspaceId, status: "open" });
      for (const t of open.filter((t) => !t.assignee && handler.accepts(t))) {
        if (candidates.length >= maxPerPass) break;
        if (dryRun) { candidates.push({ ...t, _wouldClaim: true }); continue; }
        try {
          const { task } = await tool("claim_task", { workspaceId, taskId: t.id });
          candidates.push({ ...task, orgId: workspaceId });
          log(`claimed "${t.title}"`);
        } catch (err) {
          log(`could not claim "${t.title}": ${err.message}`);
        }
      }
    }
    candidates = candidates.slice(0, maxPerPass);
    if (candidates.length === 0) { log("nothing to do"); return 0; }
    for (const task of candidates) {
      if (stopping) break;
      if (dryRun) { log(`would work "${task.title}" (${task.id})${task._wouldClaim ? ", claiming it first" : ""}`); continue; }
      await work(task);
    }
    return candidates.length;
  }

  async function work(task) {
    const wid = task.orgId;
    log(`starting "${task.title}" (${task.id}) in ${task.orgName ?? wid}`);
    await tool("update_task", { workspaceId: wid, taskId: task.id, status: "in_progress" });
    const taskDir = path.join(workdir, task.id);
    mkdirSync(taskDir, { recursive: true });
    try {
      const result = await handler.run({ task, workdir: taskDir, log, exec, env: process.env });
      const report = String(result?.report ?? "").trim() || `${handler.name} finished with no report.`;
      if (result?.blocked) {
        await tool("update_task", { workspaceId: wid, taskId: task.id, status: "blocked", report });
        log(`blocked "${task.title}": ${report.split("\n")[0]}`);
        return;
      }
      const artifacts = Array.isArray(result?.artifacts)
        ? result.artifacts.filter((a) => a && typeof a.url === "string" && /^https?:\/\//.test(a.url)).slice(0, 20)
        : [];
      await tool("complete_task", { workspaceId: wid, taskId: task.id, report: report.slice(0, 8000), ...(artifacts.length ? { artifacts } : {}) });
      log(`done "${task.title}"`);
    } catch (err) {
      const reason = `Worker "${handler.name}" hit an error: ${err instanceof Error ? err.message : String(err)}`.slice(0, 8000);
      try { await tool("update_task", { workspaceId: wid, taskId: task.id, status: "blocked", report: reason }); } catch { /* the trail keeps in_progress */ }
      log(`blocked "${task.title}": ${reason.split("\n")[0]}`);
    }
  }

  // Between passes: long-poll for changes (push delivery) and run a pass
  // as soon as something happens; a full pass still runs every --interval
  // seconds as a safety net (and when the wait endpoint is unavailable).
  let since = Date.now();
  do {
    await pass();
    if (once || stopping) break;
    const passDue = Date.now() + interval * 1000;
    while (!stopping && Date.now() < passDue) {
      const started = Date.now();
      let woken = false;
      try {
        const res = await tool("wait_for_tasks", { since, timeoutSeconds: 25, ...(claim && workspaceId ? { workspaceId } : {}) });
        since = Math.max(since, Number(res.at) || since);
        woken = res.woken === true;
      } catch (err) {
        log(`wait unavailable (${err.message.split("\n")[0]}); falling back to the interval`);
        await new Promise((r) => setTimeout(r, Math.max(5000, passDue - Date.now())));
        break;
      }
      if (woken) { log("woken by a task change"); break; }
      // A wait that returned at once means no signalling backend: pace ourselves.
      if (Date.now() - started < 2000) await new Promise((r) => setTimeout(r, 5000));
    }
  } while (!stopping);
} catch (err) {
  console.error(`pairharbor-worker: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  await mcp.close();
}
