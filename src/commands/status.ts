import { requireInit, type Ctx, type Result } from './types.ts';
import { git, GitError } from '../git.ts';
import { readRefPayload } from '../remote.ts';
import { activeTasks, analyzeTask, taskChangedFiles, touchesOf } from './shared-warnings.ts';

// task.json payload fields reported verbatim (optional keys absent, not null)
const REMOTE_TASK_FIELDS = [
  'task_id',
  'intent',
  'branch',
  'status',
  'base_commit',
  'agent_id',
  'parent_task_id',
  'updated_at',
  'host',
] as const;

interface RemoteView {
  remote_tasks: Record<string, unknown>[];
  remote_error?: string;
}

/**
 * Fetch the task registry (refs/acorde/tasks/*) from the configured remote and
 * return the tasks this machine does NOT have in its local DB. An unreachable
 * remote degrades to local-only status: remote_error is set, nothing throws.
 */
async function fetchRemoteTasks(ctx: Ctx & { remote: string }, cwd: string): Promise<RemoteView> {
  try {
    await git(['fetch', ctx.remote, '+refs/acorde/tasks/*:refs/acorde/tasks/*'], { cwd });
  } catch (err) {
    if (err instanceof GitError) {
      return { remote_tasks: [], remote_error: err.stderr.trim() || err.message };
    }
    throw err;
  }
  const { stdout } = await git(['for-each-ref', '--format=%(objectname)', 'refs/acorde/tasks/'], {
    cwd,
  });
  const shas = stdout.split('\n').filter((l) => l !== '');
  const known = new Set(
    (ctx.db.prepare('SELECT id FROM tasks').all() as { id: string }[]).map((r) => r.id),
  );
  const remote_tasks: Record<string, unknown>[] = [];
  for (const sha of shas) {
    let payload: Record<string, unknown>;
    try {
      payload = await readRefPayload({ cwd, sha });
    } catch {
      continue; // a malformed registry ref never breaks status
    }
    if (typeof payload.task_id !== 'string' || known.has(payload.task_id)) continue;
    const task: Record<string, unknown> = {};
    for (const field of REMOTE_TASK_FIELDS) {
      if (payload[field] !== undefined) task[field] = payload[field];
    }
    remote_tasks.push(task);
  }
  return { remote_tasks };
}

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

    // additive cross-machine view; without a configured remote the output
    // stays byte-identical to the local-only shape (pinned by tests)
    const remote =
      ctx.remote !== undefined
        ? await fetchRemoteTasks(ctx as Ctx & { remote: string }, cwd)
        : undefined;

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
                  : r.type === 'reference-changed'
                    ? `  risk: referenced ${r.file}#${r.symbol} changed by ${r.other_task}`
                    : `  risk: changed ${r.file}#${r.symbol}, used by ${r.other_task}`,
            ),
          ]);
    if (remote !== undefined) {
      if (remote.remote_error !== undefined) {
        lines.push(`remote ${ctx.remote}: unavailable — showing local tasks only`);
      }
      if (remote.remote_tasks.length > 0) {
        lines.push(
          `remote tasks (${ctx.remote}):`,
          ...remote.remote_tasks.map(
            (t) => `  ${t.task_id} — ${t.intent} — ${t.status} — ${t.host}`,
          ),
        );
      }
    }
    return {
      code: 0,
      data: { tasks, ...(remote !== undefined ? remote : {}) },
      human: lines.join('\n'),
    };
  } finally {
    ctx.db.close();
  }
}
