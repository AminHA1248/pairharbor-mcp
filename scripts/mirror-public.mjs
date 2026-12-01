#!/usr/bin/env node
// Copies this folder (mcp/ in PairHarbor's main repository) to its public
// copy, github.com/AminHA1248/pairharbor-mcp.
//
//   node mcp/scripts/mirror-public.mjs          show what would change
//   node mcp/scripts/mirror-public.mjs --push   commit and push it
//
// The public repository exists so the code people run from npm can be read,
// and so the Claude plugin in plugin/ has a public home (Anthropic's plugin
// directory and `claude plugin marketplace add` both read from GitHub). The
// main repository stays private; only what git tracks under mcp/ crosses
// over, as one commit per run, so none of its history does.
//
// GitHub Actions runs it on every push to main that touches mcp/
// (.github/workflows/mirror-mcp.yml, through a deploy key set as
// MIRROR_REMOTE plus GIT_SSH_COMMAND); by hand it uses your own GitHub
// sign-in. It refuses to run while mcp/ has uncommitted changes: the public
// copy should always equal a commit of the main repository.

import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PUBLIC_REPO = process.env.MIRROR_REMOTE || "https://github.com/AminHA1248/pairharbor-mcp.git";
// GitHub's no-reply address for the account: the only address that should
// ever appear in the public history.
const AUTHOR_NAME = "Amin";
const AUTHOR_EMAIL = "7672124+AminHA1248@users.noreply.github.com";
// Tracked under mcp/ but only meaningful inside the main repository.
const SKIP = [".claude/"];

const MCP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const push = process.argv.includes("--push");

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

if (git(MCP, "status", "--porcelain", "--", ".")) {
  console.error("mcp/ has uncommitted changes; commit them first.");
  process.exit(1);
}

const source = git(MCP, "rev-parse", "--short", "HEAD");
const version = JSON.parse(git(MCP, "show", "HEAD:./package.json")).version;
const files = git(MCP, "ls-files", "-z", "--", ".")
  .split("\0")
  .filter((f) => f && !SKIP.some((s) => f.startsWith(s)));

const work = mkdtempSync(path.join(tmpdir(), "pairharbor-mcp-"));
try {
  execFileSync("git", ["clone", "--quiet", "--depth", "1", PUBLIC_REPO, work], { stdio: ["ignore", "ignore", "inherit"] });
  for (const entry of readdirSync(work)) {
    if (entry !== ".git") rmSync(path.join(work, entry), { recursive: true, force: true });
  }
  for (const f of files) {
    mkdirSync(path.dirname(path.join(work, f)), { recursive: true });
    cpSync(path.join(MCP, f), path.join(work, f));
  }

  git(work, "add", "--all");
  const changed = git(work, "status", "--porcelain");
  if (!changed) {
    console.log(`Public copy already matches ${source}.`);
  } else if (!push) {
    console.log(`${files.length} files at ${source}; the public copy would change:\n${changed}\n\nRun again with --push to publish.`);
  } else {
    git(
      work,
      "-c", `user.name=${AUTHOR_NAME}`,
      "-c", `user.email=${AUTHOR_EMAIL}`,
      "commit", "--quiet",
      "-m", `pairharbor-mcp ${version} (source ${source})`,
    );
    git(work, "branch", "-M", "main");
    git(work, "push", "--quiet", "origin", "main");
    console.log(`Pushed ${files.length} files at ${source} to ${PUBLIC_REPO}`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
