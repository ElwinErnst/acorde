import { requireInit, type Result } from './types.ts';
import { activeTasks, analyzeTask, taskChangedFiles, touchesOf } from './shared-warnings.ts';

export async function runStatus(_argv: string[], cwd: string): Promise<Result> {
  const ctx = await requireInit(cwd);
  try {
    const all = activeTasks(ctx.db);
    const files = new Map<string, string[]>();
    for (const t of all) files.set(t.id, await taskChangedFiles(t, ctx.mainBranch));

    const identityOf = ctx.db.prepare('SELECT agent_id, parent_task_id FROM tasks WHERE id = ?');
    const tasks = [];
    for (const t of all) {
      const identity = identityOf.get(t.id) as {
        agent_id: string | null;
        parent_task_id: string | null;
      };
      const others = all.filter((o) => o.id !== t.id);
      const { overlaps, contract_warnings } = await analyzeTask(
        ctx.db,
        cwd,
        ctx.mainBranch,
        t,
        others,
        files.get(t.id) ?? [],
        files,
      );
      tasks.push({
        id: t.id,
        intent: t.intent,
        // keys absent (not null) when the task has no identity/lineage
        ...(identity.agent_id != null ? { agent_id: identity.agent_id } : {}),
        ...(identity.parent_task_id != null ? { parent_task_id: identity.parent_task_id } : {}),
        branch: t.branch,
        worktree_path: t.worktree_path,
        touches: touchesOf(ctx.db, t.id),
        changed_files: files.get(t.id) ?? [],
        risks: [
          ...overlaps.map((o) => ({ type: 'overlap' as const, ...o })),
          ...contract_warnings,
        ],
      });
    }

    const lines =
      tasks.length === 0
        ? ['no active tasks']
        : tasks.flatMap((t) => [
            `${t.id} — ${t.intent}`,
            ...(t.agent_id != null ? [`  agent: ${t.agent_id}`] : []),
            ...(t.parent_task_id != null ? [`  parent-task: ${t.parent_task_id}`] : []),
            `  touches: ${t.touches.join(', ') || '(none declared)'}`,
            `  changed: ${t.changed_files.join(', ') || '(nothing yet)'}`,
            ...t.risks.map((r) =>
              r.type === 'overlap'
                ? `  risk: overlap on ${r.file} with ${r.other_task}`
                : r.type === 'assumed-changed'
                  ? `  risk: assumed ${r.file}#${r.symbol} changed by ${r.other_task}`
                  : `  risk: changed ${r.file}#${r.symbol}, used by ${r.other_task}`,
            ),
          ]);
    return { code: 0, data: { tasks }, human: lines.join('\n') };
  } finally {
    ctx.db.close();
  }
}
