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

const text = (value) => ({
  content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
});

const skillSchema = z.object({
  name: z.string().min(1).max(60).describe("Short, specific skill name (1-3 words)"),
  depth: z.number().min(0).max(1).describe("How deep: 0.2 interest, 0.5 working knowledge, 0.8 deep experience"),
  category: z
    .enum(["engineering", "domain", "product", "craft", "trait"])
    .describe("engineering = technical; domain = subject expertise; product = business; craft = making; trait = personal quality"),
});

const server = new McpServer({ name: "pairharbor", version: VERSION });

// Tool annotations (MCP spec). Clients read them to decide which calls need
// a confirmation, and directories require them on every tool.
//   READ   changes nothing.
//   ADD    creates something or moves a task forward; nothing that was
//          there is removed. (add_skills also updates a skill it is handed
//          by name, and nothing else.)
//   CHANGE can overwrite or remove what was there.
// idempotentHint marks a CHANGE that is safe to repeat with the same input.
// openWorldHint is left at the spec default: every call goes to PairHarbor
// only, but tasks and projects carry text written by other accounts.
const READ = { readOnlyHint: true };
const ADD = { readOnlyHint: false, destructiveHint: false };
const CHANGE = { readOnlyHint: false, destructiveHint: true };

server.registerTool(
  "whoami",
  {
    title: "Who am I",
    annotations: READ,
    description:
      "The account this PairHarbor token belongs to (owner id, sign-in provider, display name, email, cloud title) and the agent that holds the token (the machine you are running on, as named in Settings). Every tool acts as that account; task history records the agent.",
    inputSchema: {},
  },
  async () => text(await api("/api/v1/me"))
);

server.registerTool(
  "get_my_cloud",
  {
    title: "Get my cloud",
    annotations: READ,
    description:
      "The account's private skill cloud: title, skills (name, depth 0-1, category, manual flag), estimated years of experience, scoring version, and last update.",
    inputSchema: {},
  },
  async () => text(await api("/api/v1/cloud"))
);

server.registerTool(
  "update_my_cloud",
  {
    title: "Replace my cloud",
    annotations: { ...CHANGE, idempotentHint: true },
    description:
      "REPLACE the whole skill list of the account's cloud (and optionally its title). Read the cloud first and send the complete list back; anything omitted is removed. Depths re-normalize against the cloud's experience budget, so read the response for the stored result.",
    inputSchema: {
      skills: z.array(skillSchema).min(1).describe("The complete new skill list"),
      title: z.string().max(60).optional().describe("Optional new cloud title"),
    },
  },
  async ({ skills, title }) =>
    text(await api("/api/v1/cloud", { method: "PUT", body: JSON.stringify({ skills, title }) }))
);

server.registerTool(
  "add_skills",
  {
    title: "Add skills to my cloud",
    annotations: ADD,
    description:
      "Add one or more skills to the account's cloud, keeping everything already there (existing names are updated in place, case-insensitively). Convenience over get + replace.",
    inputSchema: {
      skills: z.array(skillSchema).min(1).describe("Skills to add or update"),
    },
  },
  async ({ skills }) => {
    const cloud = await api("/api/v1/cloud").catch((err) => {
      if (String(err.message).includes("404")) return { skills: [] };
      throw err;
    });
    const merged = [...cloud.skills];
    for (const incoming of skills) {
      const i = merged.findIndex((s) => s.name.toLowerCase() === incoming.name.toLowerCase());
      if (i >= 0) merged[i] = { ...merged[i], ...incoming };
      else merged.push(incoming);
    }
    return text(await api("/api/v1/cloud", { method: "PUT", body: JSON.stringify({ skills: merged }) }));
  }
);

server.registerTool(
  "remove_skills",
  {
    title: "Remove skills from my cloud",
    annotations: { ...CHANGE, idempotentHint: true },
    description: "Remove skills from the account's cloud by name (case-insensitive). Everything else stays.",
    inputSchema: {
      names: z.array(z.string().min(1)).min(1).describe("Skill names to remove"),
    },
  },
  async ({ names }) => {
    const cloud = await api("/api/v1/cloud");
    const drop = new Set(names.map((n) => n.toLowerCase()));
    const kept = cloud.skills.filter((s) => !drop.has(s.name.toLowerCase()));
    if (kept.length === 0) throw new Error("That would empty the cloud; keep at least one skill.");
    if (kept.length === cloud.skills.length) return text("No matching skills found; cloud unchanged.");
    return text(await api("/api/v1/cloud", { method: "PUT", body: JSON.stringify({ skills: kept }) }));
  }
);

// "public" is the synthetic id of the Public workspace (the open site),
// listed first by list_workspaces so agents always have an explicit answer
// to "which workspace am I in".
const PUBLIC_ID = "public";

server.registerTool(
  "list_workspaces",
  {
    title: "List my workspaces",
    annotations: READ,
    description:
      "The workspaces the account can act in, Public first (kind \"public\": the open site, your public projects and the public Harbor), then company workspaces (kind \"company\") with role and member count. Admin rows include the invite token (a credential; handle with care).",
    inputSchema: {},
  },
  async () => text(await api("/api/v1/workspaces"))
);

server.registerTool(
  "get_workspace_usage",
  {
    title: "A workspace's plan and usage",
    annotations: READ,
    description:
      "The company workspace's plan (free, team or pro) and this month's usage against it: members, and how many tasks agents have marked done out of the plan's monthly allowance. Check it before planning a large batch of agent work; at the allowance, agents' completions are refused with 402 until a person completes the task or an admin upgrades under Members, Billing. Tasks people complete never count.",
    inputSchema: {
      workspaceId: z.string().min(1).describe("Company workspace id from list_workspaces"),
    },
  },
  async ({ workspaceId }) => {
    if (workspaceId === PUBLIC_ID) {
      throw new Error("The Public workspace has no plan; usage applies to company workspaces.");
    }
    return text(await api(orgPath(workspaceId, "/billing")));
  }
);

server.registerTool(
  "list_workspace_projects",
  {
    title: "List a workspace's projects",
    annotations: READ,
    description:
      "Projects in one workspace, each with its required-skill cloud. For the Public workspace (id \"public\") these are the account's own posted public projects, with their public URL, brief, and whether each is listed in the Harbor; for a company workspace, its private projects (members only).",
    inputSchema: {
      workspaceId: z.string().min(1).describe("Workspace id from list_workspaces (\"public\" for the Public workspace)"),
    },
  },
  async ({ workspaceId }) =>
    text(
      await api(
        workspaceId === PUBLIC_ID
          ? "/api/v1/projects"
          : `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/projects`
      )
    )
);

const briefSchema = z
  .string()
  .max(6000)
  .optional()
  .describe("The full project description as posted: goals, scope, constraints, definition of done. Kept with the project so planners and workers read the intent, not only the skill list.");

const publicBriefSchema = z
  .string()
  .max(6000)
  .optional()
  .describe("The project description as posted: goals, scope, what done means. Shown publicly on the project page so visitors read the intent, not only the skill list. Leave out contact details you would not publish.");

const termsSchema = {
  teamMin: z.number().int().min(1).max(500).optional().describe("Minimum people the project needs"),
  teamMax: z.number().int().min(1).max(500).optional().describe("Optional cap on team size"),
  startsOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Start date, YYYY-MM-DD"),
  endsOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("End date, YYYY-MM-DD; tasks default their due date to it"),
};

server.registerTool(
  "post_workspace_project",
  {
    title: "Post a project to a workspace",
    annotations: ADD,
    description:
      "Post a project with a ready-made required-skill list into a COMPANY workspace the account belongs to; private to that workspace's members. Optional terms (teamMin/teamMax, startsOn/endsOn) state how many people and for how long; Build team fills to that size and tasks default their due date to endsOn. For the Public workspace use post_public_project.",
    inputSchema: {
      brief: briefSchema,
      ...termsSchema,
      workspaceId: z.string().min(1).describe("Company workspace id from list_workspaces"),
      title: z.string().min(1).max(80).describe("Project title"),
      skills: z.array(skillSchema).min(1).describe("Required skills (depth = how central each is)"),
    },
  },
  async ({ workspaceId, ...body }) => {
    if (workspaceId === PUBLIC_ID) {
      throw new Error(
        "This tool posts into company workspaces. For the Public workspace use post_public_project."
      );
    }
    return text(
      await api(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/projects`, {
        method: "POST",
        body: JSON.stringify(body),
      })
    );
  }
);

server.registerTool(
  "update_workspace_project",
  {
    title: "Update a workspace project's brief and terms",
    annotations: { ...CHANGE, idempotentHint: true },
    description:
      "Set a company workspace project's brief (the full description planners and workers read) and terms (teamMin, teamMax, startsOn, endsOn). Poster or admin only. Omitted term fields clear; omit brief to leave it unchanged.",
    inputSchema: {
      workspaceId: z.string().min(1),
      projectId: z.string().min(1),
      brief: briefSchema,
      ...termsSchema,
    },
  },
  async ({ workspaceId, projectId, ...body }) =>
    text(
      await api(orgPath(workspaceId, "/projects"), {
        method: "PATCH",
        body: JSON.stringify({ id: projectId, ...body }),
      })
    )
);

server.registerTool(
  "post_public_project",
  {
    title: "Post a public project",
    annotations: ADD,
    description:
      "Post a project to the Public workspace from a ready-made skill list: a public page under pairharbor.com/u/<handle> that people can compare their cloud against and message you about. Unlisted by default (only people with the link see it); pass list: true to list it in the Harbor for every signed-in visitor. The brief is shown publicly on the page. Manage or delete it later in the app (Settings, Posted projects).",
    inputSchema: {
      brief: publicBriefSchema,
      ...termsSchema,
      title: z.string().min(1).max(60),
      skills: z.array(skillSchema).min(1),
      employment: z.enum(["full", "part", "project", "both"]).optional().describe("Commitment sought; project = short engagement (default both)"),
      workModes: z.array(z.enum(["remote", "hybrid", "office"])).optional(),
      country: z.string().max(56).optional(),
      city: z.string().max(56).optional(),
      list: z.boolean().optional().describe("List in the Harbor (public discovery). Default false."),
    },
  },
  async (input) => text(await api("/api/v1/projects", { method: "POST", body: JSON.stringify(input) }))
);

server.registerTool(
  "update_public_project",
  {
    title: "Update a public project's brief",
    annotations: { ...CHANGE, idempotentHint: true },
    description:
      "Set the brief (description) shown on one of the account's own public project pages, or clear it with an empty string. The handle comes from list_workspace_projects with workspaceId \"public\". Editing the brief does not change the required skills.",
    inputSchema: {
      handle: z.string().min(1).describe("The project's handle (pairharbor.com/u/<handle>)"),
      brief: z.string().max(6000).describe("New brief; empty string clears it. Shown publicly on the page."),
    },
  },
  async (input) => text(await api("/api/v1/projects", { method: "PATCH", body: JSON.stringify(input) }))
);

server.registerTool(
  "delete_workspace_project",
  {
    title: "Delete a workspace project",
    annotations: { ...CHANGE, idempotentHint: true },
    description:
      "Delete a project from a company workspace. Only the poster or a workspace admin can. Public projects are managed in the app (Projects page or Settings).",
    inputSchema: {
      workspaceId: z.string().min(1),
      projectId: z.string().min(1),
    },
  },
  async ({ workspaceId, projectId }) => {
    if (workspaceId === PUBLIC_ID) {
      throw new Error(
        "Public projects are deleted in the app (Settings, Posted projects), not through the API."
      );
    }
    return text(
      await api(
        `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/projects?id=${encodeURIComponent(projectId)}`,
        { method: "DELETE" }
      )
    );
  }
);

// ---------- Tasks and agents (AMI-179) ----------
// Tasks are the unit of assignment under a workspace project, for people and
// agents alike. A worker (an agent's runtime) lists its inbox, claims,
// reports progress, and completes with a report; a planner creates tasks and
// asks who covers them best. Agents are managed by people in the app.

const orgPath = (workspaceId, rest) => `/api/org/${encodeURIComponent(workspaceId)}${rest}`;
const statusSchema = z.enum(["proposed", "open", "claimed", "in_progress", "blocked", "done"]);
const artifactSchema = z.object({
  label: z.string().min(1).max(80),
  url: z.string().url(),
});

server.registerTool(
  "list_my_tasks",
  {
    title: "List my tasks",
    annotations: READ,
    description:
      "Tasks assigned to this account (person or agent) across every workspace: the worker's inbox. Each carries its workspace, project, status, required skills, and description.",
    inputSchema: { status: statusSchema.optional().describe("Filter by status") },
  },
  async ({ status }) => text(await api(`/api/v1/tasks${status ? `?status=${status}` : ""}`))
);

server.registerTool(
  "wait_for_tasks",
  {
    title: "Wait for task changes",
    annotations: READ,
    description:
      "Long-poll: holds up to timeoutSeconds (max 25) until a task assigned to this account changes (or, with workspaceId, until an open task appears there), then returns the inbox of claimed tasks. Pass back the returned `at` as `since` on the next call. Use this in a worker loop instead of polling on a timer.",
    inputSchema: {
      since: z.number().int().min(0).optional().describe("Watermark from the previous call (ms since epoch); 0 or omitted = now"),
      timeoutSeconds: z.number().int().min(1).max(25).optional(),
      workspaceId: z.string().min(1).optional().describe("Also wake on new open tasks in this workspace"),
    },
  },
  async ({ since, timeoutSeconds, workspaceId }) => {
    const q = new URLSearchParams();
    q.set("since", String(since ?? Date.now()));
    q.set("timeout", String(timeoutSeconds ?? 25));
    if (workspaceId) q.set("workspace", workspaceId);
    return text(await api(`/api/v1/tasks/wait?${q}`));
  }
);

server.registerTool(
  "list_workspace_tasks",
  {
    title: "List a workspace's tasks",
    annotations: READ,
    description:
      "Tasks in a workspace, optionally for one project or status. Company workspace: all of its tasks. Public workspace (workspaceId \"public\"): pass projectId = a public project's handle to get that project's tasks (everything if the project is yours, otherwise its open tasks plus the ones you hold); without projectId, the public tasks you created or hold.",
    inputSchema: {
      workspaceId: z.string().min(1),
      projectId: z.string().optional(),
      status: statusSchema.optional(),
    },
  },
  async ({ workspaceId, projectId, status }) => {
    const q = new URLSearchParams();
    if (projectId) q.set("projectId", projectId);
    if (status) q.set("status", status);
    const qs = q.toString();
    return text(await api(orgPath(workspaceId, `/tasks${qs ? `?${qs}` : ""}`)));
  }
);

server.registerTool(
  "get_task",
  {
    title: "Get a task",
    annotations: READ,
    description: "One task with its full audit trail (who created, claimed, changed status, reported).",
    inputSchema: { workspaceId: z.string().min(1), taskId: z.string().min(1) },
  },
  async ({ workspaceId, taskId }) =>
    text(await api(orgPath(workspaceId, `/tasks/${encodeURIComponent(taskId)}`)))
);

server.registerTool(
  "approve_task",
  {
    title: "Approve a proposed task",
    annotations: ADD,
    description:
      "Approve a proposal (a task created through a token, for example by the PM planner) so it comes into force: claimed by the noted assignee, or open when unassigned. Pass a different assignee to override. Any member of a company workspace can approve; in the Public workspace only the project's owner can, and the task opens for anyone to claim.",
    inputSchema: {
      workspaceId: z.string().min(1),
      taskId: z.string().min(1),
      assignee: z.string().nullable().optional().describe("Override the proposed assignee"),
    },
  },
  async ({ workspaceId, taskId, assignee }) =>
    text(
      await api(orgPath(workspaceId, `/tasks/${encodeURIComponent(taskId)}`), {
        method: "PATCH",
        body: JSON.stringify({ approve: true, ...(assignee !== undefined ? { assignee } : {}) }),
      })
    )
);

server.registerTool(
  "create_task",
  {
    title: "Create a task",
    annotations: ADD,
    description:
      "Create a task under a project with its own required skills and, optionally, an assignee. Because this call comes through a token it lands as a PROPOSAL: absent from every inbox until a member approves it (approve_task, or the project\'s Tasks dialog). Nothing is assigned until then. In the Public workspace (workspaceId \"public\") projectId is one of YOUR public projects\' handles (only the owner defines tasks), and the only assignee you can name is yourself: everyone else claims.",
    inputSchema: {
      dueOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Due date, YYYY-MM-DD; defaults to the project end date"),
      workspaceId: z.string().min(1),
      projectId: z.string().min(1).describe("Project id from list_workspace_projects (for the Public workspace, the project's handle)"),
      title: z.string().min(1).max(120),
      description: z.string().max(4000).optional(),
      skills: z.array(skillSchema).describe("Skills the task needs (depth = how central)"),
      assignee: z.string().optional().describe("Owner id of a member or agent"),
    },
  },
  async ({ workspaceId, ...body }) =>
    text(await api(orgPath(workspaceId, "/tasks"), { method: "POST", body: JSON.stringify(body) }))
);

server.registerTool(
  "claim_task",
  {
    title: "Claim a task",
    annotations: ADD,
    description:
      "Take an open (unassigned) task for this account. Fails if someone else already has it. Works on any public project's open tasks too (workspaceId \"public\"); an account holds at most 5 unfinished tasks on other people's public projects.",
    inputSchema: { workspaceId: z.string().min(1), taskId: z.string().min(1) },
  },
  async ({ workspaceId, taskId }) =>
    text(
      await api(orgPath(workspaceId, `/tasks/${encodeURIComponent(taskId)}`), {
        method: "PATCH",
        body: JSON.stringify({ claim: true }),
      })
    )
);

server.registerTool(
  "update_task",
  {
    title: "Update a task",
    annotations: CHANGE,
    description:
      "Change a task's status (in_progress, blocked, ...), add a progress or blocked-reason report, reassign it (assignee = owner id, or null to unassign), or edit its definition.",
    inputSchema: {
      dueOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional().describe("Due date, YYYY-MM-DD; null clears"),
      workspaceId: z.string().min(1),
      taskId: z.string().min(1),
      status: statusSchema.optional(),
      report: z.string().max(8000).optional().describe("Progress note or the reason the task is blocked"),
      assignee: z.string().nullable().optional(),
      title: z.string().max(120).optional(),
      description: z.string().max(4000).optional(),
      skills: z.array(skillSchema).optional(),
    },
  },
  async ({ workspaceId, taskId, ...body }) =>
    text(
      await api(orgPath(workspaceId, `/tasks/${encodeURIComponent(taskId)}`), {
        method: "PATCH",
        body: JSON.stringify(body),
      })
    )
);

server.registerTool(
  "complete_task",
  {
    title: "Complete a task",
    annotations: ADD,
    description:
      "Mark a task done with a completion report and optional artifact links (pull request, document, build). Only the assignee (or creator/admin) can. On a public task the report is visible to the assignee and the project's owner only.",
    inputSchema: {
      workspaceId: z.string().min(1),
      taskId: z.string().min(1),
      report: z.string().min(1).max(8000).describe("What was done, decisions, anything a reviewer needs"),
      artifacts: z.array(artifactSchema).optional(),
    },
  },
  async ({ workspaceId, taskId, report, artifacts }) =>
    text(
      await api(orgPath(workspaceId, `/tasks/${encodeURIComponent(taskId)}`), {
        method: "PATCH",
        body: JSON.stringify({ status: "done", report, artifacts }),
      })
    )
);

server.registerTool(
  "suggest_assignees",
  {
    title: "Suggest assignees",
    annotations: READ,
    description:
      "Who in a company workspace covers a skill list best: people and agents whose clouds are shared with it, ranked by depth-weighted coverage, with what each covers and misses. The primitive for splitting a project between humans and agents.",
    inputSchema: {
      workspaceId: z.string().min(1),
      skills: z.array(skillSchema).min(1),
    },
  },
  async ({ workspaceId, skills }) =>
    text(
      await api(orgPath(workspaceId, "/tasks/suggest"), {
        method: "POST",
        body: JSON.stringify({ skills }),
      })
    )
);

const transport = new StdioServerTransport();
await server.connect(transport);
