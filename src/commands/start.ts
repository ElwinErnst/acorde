import { parseArgs } from 'node:util';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { git } from '../git.ts';
import { globsOverlap } from '../glob.ts';
import { captureSignature } from '../capture/index.ts';
import { UsageError } from '../errors.ts';
import { publishTask } from './registry.ts';
import { requireInit, parseFlags, type Result } from './types.ts';

export function newTaskId(intent: string, isTaken: (id: string) => boolean = () => false): string {
  const slug = intent
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .split('-')
    .slice(0, 4)
    .join('-')
    .slice(0, 24)
    .replace(/-+$/, '');
  for (let attempt = 0; attempt < 100; attempt++) {
    const id = `${slug || 'task'}-${randomBytes(2).toString('hex')}`;
    if (!isTaken(id)) return id;
  }
  throw new UsageError(`could not find a free task id for "${intent}" — clean up old acorde branches/worktrees`);
}

export async function runStart(argv: string[], cwd: string): Promise<Result> {
  const { values, positionals } = parseFlags(() =>
    parseArgs({
      args: argv,
      options: {
        touches: { type: 'string', multiple: true },
        assumes: { type: 'string', multiple: true },
        path: { type: 'string' },
        agent: { type: 'string' },
        'parent-task': { type: 'string' },
      },
      allowPositionals: true,
    }),
  );
  const intent = positionals[0];
  if (!intent) {
    throw new UsageError(
      'missing intent — usage: acorde start "<intent>" [--touches <glob>]... [--assumes <file#symbol>]...',
    );
  }
  const ctx = await requireInit(cwd);
  try {
    // lineage must point at a real task — validate BEFORE creating branch or worktree
    const parentTaskId = values['parent-task'] ?? null;
    if (parentTaskId !== null) {
      const parent = ctx.db.prepare('SELECT id FROM tasks WHERE id = ?').get(parentTaskId);
      if (!parent) {
        throw new UsageError(`--parent-task ${parentTaskId} does not match any known task id`);
      }
    }

    const baseCommit = (await git(['rev-parse', ctx.mainBranch], { cwd })).stdout.trim();

    // validate every assumed contract BEFORE creating branch or worktree
    const assumes: Array<{ file: string; symbol: string; signature: string }> = [];
    for (const spec of values.assumes ?? []) {
      const [file, symbol] = spec.split('#');
      if (!file || !symbol) {
        throw new UsageError(`invalid --assumes "${spec}" — expected <file>#<symbol>`);
      }
      const signature = await captureSignature({
        repoDir: cwd,
        commit: baseCommit,
        file,
        symbol,
        captureCmd: ctx.captureCmd,
      });
      if (!signature) {
        // null = not exported there; '' = a kind we cannot sign (e.g. namespace) —
        // accepting either would make the code-3 hard gate vacuously pass later
        throw new UsageError(
          `cannot assume ${file}#${symbol}: ${
            signature === null
              ? `not an export of ${file} at ${ctx.mainBranch} (${baseCommit.slice(0, 7)})`
              : 'unsupported symbol kind for signature capture (v1 supports function, const, type, interface, class, enum)'
          }`,
        );
      }
      assumes.push({ file, symbol, signature });
    }

    const mainRoot = dirname(ctx.commonDir);
    const defaultPath = (id: string): string => resolve(mainRoot, '..', 'acorde-worktrees', id);
    const existingBranches = new Set(
      (
        await git(['for-each-ref', '--format=%(refname:short)', 'refs/heads/acorde/'], { cwd })
      ).stdout
        .split('\n')
        .filter(Boolean),
    );
    const taskId = newTaskId(
      intent,
      (id) => existingBranches.has(`acorde/${id}`) || existsSync(defaultPath(id)),
    );
    const branch = `acorde/${taskId}`;
    // resolve a relative --path now: status/check run git inside the stored
    // path, so a path relative to THIS cwd would look empty from any other cwd
    const worktreePath = values.path !== undefined ? resolve(cwd, values.path) : defaultPath(taskId);

    await git(['branch', branch, baseCommit], { cwd });
    const now = Date.now();
    let worktreeCreated = false;
    try {
      await git(['worktree', 'add', worktreePath, branch], { cwd });
      worktreeCreated = true;
      ctx.db
        .prepare(
          'INSERT INTO tasks (id, intent, branch, worktree_path, base_commit, status, created_at, updated_at, agent_id, parent_task_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(taskId, intent, branch, worktreePath, baseCommit, 'active', now, now, values.agent ?? null, parentTaskId);
      const insTouch = ctx.db.prepare('INSERT INTO touches (task_id, glob) VALUES (?, ?)');
      for (const glob of values.touches ?? []) insTouch.run(taskId, glob);
      const insAssume = ctx.db.prepare(
        'INSERT INTO assumes (task_id, file, symbol, signature_at_start) VALUES (?, ?, ?, ?)',
      );
      for (const a of assumes) insAssume.run(taskId, a.file, a.symbol, a.signature);
    } catch (err) {
      // never leave a half-created task behind: best-effort rollback of rows,
      // worktree and branch (in that order), then surface the original error.
      // The pre-existing directory that made `worktree add` fail is NOT ours
      // to delete, so the worktree is only removed when the add succeeded.
      for (const [table, col] of [
        ['assumes', 'task_id'],
        ['touches', 'task_id'],
        ['tasks', 'id'],
      ]) {
        try {
          ctx.db.prepare(`DELETE FROM ${table} WHERE ${col} = ?`).run(taskId);
        } catch {
          /* the DB itself may be what failed */
        }
      }
      if (worktreeCreated) {
        try {
          await git(['worktree', 'remove', '--force', worktreePath], { cwd });
        } catch {
          /* best-effort */
        }
      }
      try {
        await git(['branch', '-D', branch], { cwd });
      } catch {
        /* best-effort */
      }
      throw err;
    }

    // case A: warn (never block) when declared scopes cross another active task
    const warnings: Array<{
      type: string;
      other_task: string;
      other_intent: string;
      globs: [string, string];
    }> = [];
    const others = ctx.db
      .prepare(
        "SELECT t.id, t.intent, g.glob FROM tasks t JOIN touches g ON g.task_id = t.id WHERE t.status = 'active' AND t.id <> ?",
      )
      .all(taskId) as Array<{ id: string; intent: string; glob: string }>;
    for (const mine of values.touches ?? []) {
      for (const other of others) {
        if (globsOverlap(mine, other.glob)) {
          warnings.push({
            type: 'overlap',
            other_task: other.id,
            other_intent: other.intent,
            globs: [mine, other.glob],
          });
        }
      }
    }
    // v0.3 registry (opt-in via init --remote): advertise the task over the wire.
    // A publish failure never fails start — the task is already fully created
    // locally; the next `acorde sync` republishes own task refs.
    let registryPublished: boolean | undefined;
    if (ctx.remote !== undefined) {
      try {
        await publishTask({
          cwd,
          remote: ctx.remote,
          task: {
            id: taskId,
            intent,
            branch,
            status: 'active',
            base_commit: baseCommit,
            agent_id: values.agent ?? null,
            parent_task_id: parentTaskId,
            updated_at: now,
          },
        });
        registryPublished = true;
      } catch {
        registryPublished = false;
      }
    }

    const data = {
      task_id: taskId,
      branch,
      worktree_path: worktreePath,
      base_commit: baseCommit,
      warnings,
      ...(registryPublished !== undefined ? { registry_published: registryPublished } : {}),
    };
    const human = [
      `task ${taskId} started`,
      `  branch:   ${branch}`,
      `  worktree: ${worktreePath}`,
      `  base:     ${baseCommit.slice(0, 7)} (${ctx.mainBranch})`,
      ...warnings.map(
        (w) =>
          `  warning: scope overlaps task ${w.other_task} ("${w.other_intent}"): ${w.globs[0]} ↔ ${w.globs[1]}`,
      ),
      ...(registryPublished === false
        ? [
            `  warning: could not publish refs/acorde/tasks/${taskId} to remote "${ctx.remote}" — acorde sync will retry`,
          ]
        : []),
    ].join('\n');
    return { code: 0, data, human };
  } finally {
    ctx.db.close();
  }
}
