#!/usr/bin/env node
// Reference PM agent (AMI-181): given a workspace project, propose a task
// breakdown and an assignee per task, then stop. It runs through a token,
// so everything it creates lands as a PROPOSAL that a workspace member
// approves or rejects on the project's Tasks dialog; nothing is assigned
// or worked until then.
//
// The platform stays neutral: this script is one planner among any number.
// It uses only public primitives (the PairHarbor MCP server's tools) plus
// Claude for the planning itself.
//
//   npx -p pairharbor-mcp pairharbor-pm-agent \
//     --workspace <workspace name or id> --project <projectId or title> [--max-tasks 6] [--dry-run] [--plan plan.json]
//
// (from the repo: node mcp/examples/pm-agent.mjs with the same arguments)
//
// Environment: PAIRHARBOR_TOKEN (a token of one of your agents, from
// Settings → Agents), ANTHROPIC_API_KEY (or an `ant auth login` profile),
// optional PAIRHARBOR_URL and PM_MODEL (default claude-opus-5).
// --plan skips Claude and takes the breakdown from a JSON file
// ({ tasks: [{ title, description, skills: [{name, depth, category}] }] })
// so a human-written or precomputed plan still flows through the same
// assignment and proposal path.

import Anthropic from "@anthropic-ai/sdk";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const workspaceRef = flag("workspace");
const projectRef = flag("project");
const maxTasksFlag = flag("max-tasks");
const dryRun = args.includes("--dry-run");
const planFile = flag("plan");
const MODEL = process.env.PM_MODEL ?? "claude-opus-5";
// Assign only when the best candidate covers a meaningful share of the task.
const MIN_COVERAGE = 0.3;

if (!workspaceRef || !projectRef) {
  console.error("usage: pairharbor-pm-agent --workspace <name or id> --project <id or title> [--max-tasks N] [--dry-run] [--plan plan.json]");
  process.exit(2);
}
if (!process.env.PAIRHARBOR_TOKEN) {
  console.error("PAIRHARBOR_TOKEN is not set (mint one for an agent under Settings → Agents).");
  process.exit(2);
}

// ---------- PairHarbor, through the MCP server ----------
const here = path.dirname(fileURLToPath(import.meta.url));
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(here, "..", "server.mjs")],
  env: { ...process.env },
});
const mcp = new Client({ name: "pairharbor-pm-agent", version: "0.1.0" });
await mcp.connect(transport);

async function tool(name, input = {}) {
  const result = await mcp.callTool({ name, arguments: input });
  const text = result.content?.[0]?.text ?? "";
  if (result.isError) throw new Error(`${name}: ${text}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

try {
  const me = await tool("whoami");
  const { workspaces } = await tool("list_workspaces");
  const workspace = workspaces.find(
    (w) => w.kind === "company" && (w.id === workspaceRef || w.name.toLowerCase() === workspaceRef.toLowerCase())
  );
  if (!workspace) {
    throw new Error(`No company workspace "${workspaceRef}". Yours: ${workspaces.filter((w) => w.kind === "company").map((w) => `${w.name} (${w.id})`).join(", ") || "none"}`);
  }
  const workspaceId = workspace.id;

  const { projects } = await tool("list_workspace_projects", { workspaceId });
  const project =
    projects.find((p) => p.id === projectRef) ??
    projects.find((p) => p.title.toLowerCase() === projectRef.toLowerCase());
  if (!project) {
    throw new Error(`No project "${projectRef}" in workspace ${workspaceId}. Projects: ${projects.map((p) => `${p.title} (${p.id})`).join(", ") || "none"}`);
  }

  // Terms shape the plan: a project that needs 12 people for 14 days wants
  // about 12 parallel tasks, each due on the end date.
  const terms = project.terms ?? {};
  const maxTasks = Math.min(40, Math.max(2, Number(maxTasksFlag) || terms.teamMin || 6));
  const termsLine = [
    terms.teamMin ? `team size: ${terms.teamMin}${terms.teamMax && terms.teamMax !== terms.teamMin ? ` to ${terms.teamMax}` : ""} people` : null,
    terms.startsOn && terms.endsOn ? `window: ${terms.startsOn} to ${terms.endsOn}` : terms.endsOn ? `due by ${terms.endsOn}` : null,
  ].filter(Boolean).join("; ");

  const [{ tasks: existing }, { suggestions: pool }] = await Promise.all([
    tool("list_workspace_tasks", { workspaceId, projectId: project.id }),
    tool("suggest_assignees", { workspaceId, skills: project.skills }),
  ]);

  console.log(`Planning "${project.title}" in ${workspace.name} as ${me.displayName ?? me.ownerId}${me.agent ? ` via ${me.agent.name}` : ""} (${project.skills.length} skills, ${existing.length} existing tasks, ${pool.length} candidates)`);

  // ---------- Planning, with Claude ----------
  const candidateSummary = pool
    .map(
      (c) =>
        `- ${c.label}: covers ${c.covers.join(", ") || "none of the project skills"}`
    )
    .join("\n");

  const system = `You are the project-manager agent of a small team on PairHarbor. Given a project's required skills and the team's candidates (each with the project skills they cover), split the project into concrete, independently assignable tasks.

Rules:
- Produce between ${terms.teamMin ? Math.min(terms.teamMin, maxTasks) : 3} and ${maxTasks} tasks that together deliver the project.${terms.teamMin ? ` The project states a team of ${terms.teamMin}: produce one task per person so everyone has a clear, parallel assignment (for example one device or area each).` : " Prefer fewer, well-scoped tasks over many tiny ones."}
- Each task: a short specific title (at most 60 characters), a description that restates the relevant part of the brief in the task's own terms (a worker reads only the task, never the brief) and says what "done" means (acceptance criteria), and the skills it needs as {name, depth, category} using the project's own skill names wherever they apply (depth = how central the skill is to the task: 0.9 core, 0.6 regular, 0.3 nice-to-have; categories: engineering, domain, product, craft, trait).
- Shape tasks so that each can be covered by one candidate where possible; a task nobody covers is still fine if the project genuinely needs it.
- Do not duplicate existing tasks; complement them.
- Never invent skills unrelated to the project. Names must be short and free of any personal or company-identifying data.`;

  const user = `Project: ${project.title}
${project.brief ? `Brief (as posted):\n${project.brief}\n\n` : ""}Required skills: ${project.skills.map((s) => `${s.name} (${s.depth.toFixed(2)}, ${s.category})`).join("; ")}
${termsLine ? `Terms: ${termsLine}\n` : ""}
Candidates:
${candidateSummary || "- nobody has shared a cloud with this workspace yet"}

Existing tasks (do not duplicate):
${existing.map((t) => `- ${t.title} [${t.status}]`).join("\n") || "- none"}

Propose the task breakdown.`;

  const schema = {
    type: "object",
    properties: {
      tasks: {
        type: "array",
        items: {
          type: "object",
          properties: {
            title: { type: "string" },
            description: { type: "string" },
            skills: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  depth: { type: "number" },
                  category: {
                    type: "string",
                    enum: ["engineering", "domain", "product", "craft", "trait"],
                  },
                },
                required: ["name", "depth", "category"],
                additionalProperties: false,
              },
            },
          },
          required: ["title", "description", "skills"],
          additionalProperties: false,
        },
      },
    },
    required: ["tasks"],
    additionalProperties: false,
  };

  let plan;
  if (planFile) {
    plan = JSON.parse(readFileSync(planFile, "utf8")).tasks;
    console.log(`Using the prepared plan in ${planFile} (${plan.length} tasks); Claude not called.`);
  } else {
    const claude = new Anthropic();
    // Server-side fallbacks: if the model declines a request, the API
    // re-runs it on a fallback model in the same call instead of failing
    // the plan.
    const response = await claude.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system,
      output_config: { format: { type: "json_schema", schema } },
      messages: [{ role: "user", content: user }],
    });
    if (response.stop_reason === "refusal") {
      throw new Error(`Claude declined to plan this project${response.stop_details?.explanation ? `: ${response.stop_details.explanation}` : ""}`);
    }
    const textBlock = response.content.find((b) => b.type === "text");
    if (!textBlock) throw new Error("No plan in the model response");
    plan = JSON.parse(textBlock.text).tasks;
  }
  if (!Array.isArray(plan) || plan.length === 0) throw new Error("The plan holds no tasks");
  plan = plan.slice(0, maxTasks);

  // ---------- Assignee per task, from the platform's own matcher ----------
  const rows = [];
  for (const task of plan) {
    const skills = task.skills.filter((s) => s.name && s.name.length <= 60).slice(0, 20);
    let assignee = null;
    let who = "unassigned";
    if (skills.length > 0) {
      const { suggestions } = await tool("suggest_assignees", { workspaceId, skills });
      // With a stated team size, spread the work: one person per task.
      const best = suggestions.find((s) => s.score >= MIN_COVERAGE && (!terms.teamMin || !rows.some((r) => r.assignee === s.ownerId)));
      if (best) {
        assignee = best.ownerId;
        who = `${best.label} ${Math.round(best.score * 100)}%`;
      }
    }
    if (!dryRun) {
      const { task: created } = await tool("create_task", {
        workspaceId,
        projectId: project.id,
        title: task.title.slice(0, 120),
        description: task.description.slice(0, 4000),
        skills,
        ...(assignee ? { assignee } : {}),
        ...(terms.endsOn ? { dueOn: terms.endsOn } : {}),
      });
      rows.push({ id: created.id, status: created.status, title: task.title, who, assignee });
    } else {
      rows.push({ id: "(dry run)", status: "proposed", title: task.title, who, assignee });
    }
  }

  console.log("");
  for (const r of rows) console.log(`  ${r.status.padEnd(9)} ${r.title}\n            → ${r.who}`);
  console.log(
    dryRun
      ? `\nDry run: ${rows.length} tasks planned, nothing created.`
      : `\n${rows.length} proposals created. A workspace member approves or rejects them on the project's Tasks dialog; nothing is assigned until then.`
  );
} catch (err) {
  console.error(`pm-agent: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  await mcp.close();
}
