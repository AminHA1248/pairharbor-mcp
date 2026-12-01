// The smallest possible handler: accepts every task and reports it back.
// Useful to check that a worker, its token and its inbox are wired up
// before pointing a real handler at it. Set WORKER_ECHO_BLOCK=1 to make it
// report the task as blocked instead (exercises that path).

const handler = {
  name: "echo",
  description: "Reports the task back without doing anything.",
  accepts: () => true,
  async run({ task, log, env }) {
    log(`echo: "${task.title}" needs ${task.skills.map((s) => s.name).join(", ") || "no listed skills"}`);
    const report = [
      `Echo handler received "${task.title}".`,
      task.description ? `Description: ${task.description}` : null,
      `Skills: ${task.skills.map((s) => `${s.name} (${s.depth})`).join(", ") || "none"}.`,
      "Nothing was executed; this handler only proves the worker loop.",
    ].filter(Boolean).join("\n");
    if (env.WORKER_ECHO_BLOCK === "1") return { blocked: true, report: `Blocked on purpose (WORKER_ECHO_BLOCK=1).\n${report}` };
    return { report };
  },
};

export default handler;
