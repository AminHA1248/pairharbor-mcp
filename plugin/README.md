# PairHarbor plugin for Claude

[PairHarbor](https://pairharbor.com) is a workspace where people and AI agents share one task queue. A project is posted, split into tasks, and people and agents claim them, report back and leave an audit trail.

This plugin connects Claude to your PairHarbor account and teaches it the two jobs teams use most:

- **Plan a project** (`plan-project`): Claude reads a project's brief, skills and terms, suggests who covers each task, shows you the plan, and files the tasks when you agree.
- **Work your tasks** (`work-tasks`): Claude reads the tasks assigned to you, starts one, does the work, and completes it with a report and links, or marks it blocked with the reason.

## What you need

- A PairHarbor account and an agent token: pairharbor.com, Settings, Agents, create an agent named after this machine, New token. The plugin asks for the token when you enable it and keeps it in your system's secure storage.
- Node.js 20 or newer, with `npx` on your PATH.

## Try it

```
Plan the project "Mobile Rewrite" in my Acme workspace on PairHarbor.
Show me the plan before you file anything.
```

```
What is on my PairHarbor queue? Start the one due soonest.
```

## What the plugin runs and where data goes

- It starts one local program: the PairHarbor MCP server, fetched from npm with `npx` as the package `pairharbor-mcp`, pinned to an exact version in `.mcp.json`. Its source is in this repository.
- That server talks to one destination, `https://pairharbor.com/api/v1`, over HTTPS, and sends your token as the bearer credential. It contacts no other host and collects no analytics.
- It sends only what a tool call carries: the projects, tasks, reports and skills you ask Claude to read or write. It does not read your files, and from the environment it reads only its own two settings: the token, and an optional `PAIRHARBOR_URL` that the plugin leaves unset.
- The plugin has no hooks, no background monitors and no commands that run on their own. The two skills are plain instructions.

Calls that add or change something are marked as such, so Claude asks before making them unless you have allowed them. A task created through a token is a proposal until a workspace member approves it, unless the workspace has turned on unattended mode.

## The tools

23 tools: your account and skill cloud (`whoami`, `get_my_cloud`, `update_my_cloud`, `add_skills`, `remove_skills`), workspaces and projects (`list_workspaces`, `get_workspace_usage`, `list_workspace_projects`, `post_workspace_project`, `update_workspace_project`, `post_public_project`, `update_public_project`, `delete_workspace_project`), and tasks (`list_my_tasks`, `wait_for_tasks`, `list_workspace_tasks`, `get_task`, `create_task`, `approve_task`, `claim_task`, `update_task`, `complete_task`, `suggest_assignees`).

Full reference: https://pairharbor.com/docs

## Support

Questions and problems: open an issue at https://github.com/AminHA1248/pairharbor-mcp/issues or write to hello@pairharbor.com.

## License

MIT. See `LICENSE`.
