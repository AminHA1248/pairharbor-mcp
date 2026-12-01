// Coding handler: hands the task to Claude Code in headless mode inside a
// repository checkout on this machine, on a branch named after the task,
// and reports Claude's own summary plus the branch. Nothing is merged;
// a person reviews the branch (or the pushed PR link) like any other.
//
// Environment
//   WORKER_REPO         path to the repository checkout (required)
//   WORKER_CLAUDE_BIN   the Claude Code command (default: claude)
//   WORKER_CLAUDE_ARGS  extra flags, space separated (default: --permission-mode acceptEdits)
//   WORKER_PUSH=1       push the branch to origin when done and link it as an artifact
//   WORKER_TIMEOUT      seconds before the run is killed (default 1800)
//   WORKER_GIT=0        skip branch handling (work directly on the current checkout)

import { existsSync } from "node:fs";

const MODEL_HINT = "";

const handler = {
  name: "claude-code",
  description: "Runs Claude Code headless on a repository to complete the task on its own branch.",
  accepts: (task) =>
    task.skills.length === 0 || task.skills.some((s) => s.category === "engineering"),

  async run({ task, log, exec, env }) {
    const repo = env.WORKER_REPO;
    if (!repo || !existsSync(repo)) {
      return { blocked: true, report: "WORKER_REPO is not set or does not exist on this machine." };
    }
    const bin = env.WORKER_CLAUDE_BIN || "claude";
    const extra = (env.WORKER_CLAUDE_ARGS ?? "--permission-mode acceptEdits").split(/\s+/).filter(Boolean);
    const timeout = (Number(env.WORKER_TIMEOUT) || 1800) * 1000;
    const useGit = env.WORKER_GIT !== "0";
    const branch = `pairharbor/task-${task.id}`;
    let start = null;

    if (useGit) {
      const st = await exec("git", ["status", "--porcelain"], { cwd: repo });
      if (st.code !== 0) return { blocked: true, report: `WORKER_REPO is not a git repository: ${st.stderr.trim()}` };
      if (st.stdout.trim()) return { blocked: true, report: "The repository has uncommitted changes; the worker only starts from a clean tree." };
      const co = await exec("git", ["checkout", "-B", branch], { cwd: repo });
      if (co.code !== 0) return { blocked: true, report: `Could not create branch ${branch}: ${co.stderr.trim()}` };
      start = (await exec("git", ["rev-parse", "HEAD"], { cwd: repo })).stdout.trim();
      log(`on branch ${branch}`);
    }

    const prompt = [
      `You are completing a task from PairHarbor for project "${task.projectTitle ?? task.projectId}"${task.orgName ? ` in workspace "${task.orgName}"` : ""}.`,
      "",
      `Task: ${task.title}`,
      task.description ? `\n${task.description}` : "",
      "",
      `Required skills: ${task.skills.map((s) => s.name).join(", ") || "not specified"}.${task.dueOn ? ` Due ${task.dueOn}.` : ""}`,
      "",
      "Work in this repository. Make the smallest change that fully completes the task, keep lint and build passing, and commit your work with a clear message (do not push). When finished, reply with a short report for a reviewer: what changed (files), how you verified it, and anything left open. Do not include secrets in the report.",
      MODEL_HINT,
    ].join("\n");

    log(`running ${bin} ${extra.join(" ")} (timeout ${timeout / 1000}s)`);
    const run = await exec(bin, ["-p", prompt, "--output-format", "json", ...extra], { cwd: repo, timeout });
    if (run.code !== 0) {
      throw new Error(`${bin} exited with code ${run.code}: ${(run.stderr || run.stdout).trim().slice(0, 1500)}`);
    }
    let summary = run.stdout.trim();
    let cost = null;
    try {
      const parsed = JSON.parse(run.stdout);
      summary = String(parsed.result ?? parsed.text ?? summary);
      if (typeof parsed.total_cost_usd === "number") cost = parsed.total_cost_usd;
    } catch {
      // plain text output is fine too
    }

    const artifacts = [];
    const lines = [summary.trim()];
    if (useGit) {
      const count = await exec("git", ["rev-list", "--count", `${start}..HEAD`], { cwd: repo });
      const commits = Number(count.stdout.trim()) || 0;
      lines.push("", `Branch ${branch}: ${commits} commit${commits === 1 ? "" : "s"} on this machine (${repo}).`);
      if (env.WORKER_PUSH === "1" && commits > 0) {
        const push = await exec("git", ["push", "-u", "origin", branch], { cwd: repo });
        if (push.code === 0) {
          const remote = (await exec("git", ["remote", "get-url", "origin"], { cwd: repo })).stdout.trim();
          const m = /github\.com[:/]([^/]+\/[^/.]+)/.exec(remote);
          if (m) artifacts.push({ label: `branch ${branch}`, url: `https://github.com/${m[1]}/tree/${branch}` });
          lines.push("Pushed to origin.");
        } else {
          lines.push(`Push failed: ${push.stderr.trim().slice(0, 300)}`);
        }
      }
    }
    if (cost !== null) lines.push(`Claude Code cost: $${cost.toFixed(2)}.`);
    return { report: lines.join("\n"), artifacts };
  },
};

export default handler;
