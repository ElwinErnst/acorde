import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git, GitError } from '../git.ts';
import { matchGlob } from '../glob.ts';
import { changedFiles } from '../diff.ts';
import { CODES } from '../codes.ts';
import { UsageError } from '../errors.ts';
import { requireInit, type Result } from './types.ts';
import {
  activeTasks,
  analyzeTask,
  taskChangedFiles,
  touchesOf,
  type TaskRow,
} from './shared-warnings.ts';

export async function runCheck(_argv: string[], cwd: string): Promise<Result> {
  const ctx = await requireInit(cwd);
  try {
    const branch = (await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd })).stdout.trim();
    const all = activeTasks(ctx.db);
    const task = all.find((t) => t.branch === branch);
    if (!task) {
      throw new UsageError(`no active acorde task for branch ${branch} — run check inside a task worktree`);
    }
    const others = all.filter((t) => t.id !== task.id);
    const head = (await git(['rev-parse', 'HEAD'], { cwd })).stdout.trim();
    const myFiles = await changedFiles(cwd, ctx.mainBranch);
    const myTouches = touchesOf(ctx.db, task.id);

    const outOfScope =
      myTouches.length === 0 ? [] : myFiles.filter((f) => !myTouches.some((g) => matchGlob(g, f)));

    const otherFiles = new Map<string, string[]>();
    for (const other of others) {
      otherFiles.set(other.id, await taskChangedFiles(other, ctx.mainBranch));
    }

    const { overlaps, contract_warnings: contractWarnings } = await analyzeTask(
      ctx.db,
      cwd,
      ctx.mainBranch,
      task,
      others,
      myFiles,
      otherFiles,
    );

    // merge simulation against each active task, in a temp worktree (theirs untouched)
    const mergeSimulations: Array<{ other_task: string; clean: boolean }> = [];
    for (const other of others) {
      mergeSimulations.push({
        other_task: other.id,
        clean: await simulateMerge(cwd, head, other),
      });
    }

    const findings =
      outOfScope.length > 0 ||
      overlaps.length > 0 ||
      contractWarnings.length > 0 ||
      mergeSimulations.some((m) => !m.clean);
    const data = {
      task_id: task.id,
      out_of_scope: outOfScope,
      overlaps,
      contract_warnings: contractWarnings,
      merge_simulations: mergeSimulations,
    };
    const lines = [`check ${task.id}: ${findings ? 'findings' : 'clean'}`];
    for (const f of outOfScope) lines.push(`  out of scope: ${f}`);
    for (const o of overlaps) lines.push(`  overlap: ${o.file} also changed/scoped by ${o.other_task}`);
    for (const w of contractWarnings) {
      lines.push(
        w.type === 'assumed-changed'
          ? `  warning: ${w.file}#${w.symbol} (assumed) changed by ${w.other_task}`
          : w.type === 'reference-changed'
            ? `  warning: ${w.file}#${w.symbol} (referenced by your changes) changed by ${w.other_task}`
            : `  warning: you changed ${w.file}#${w.symbol}, used by ${w.other_task}`,
      );
    }
    for (const m of mergeSimulations) {
      lines.push(`  merge with ${m.other_task}: ${m.clean ? 'clean' : 'CONFLICT'}`);
    }
    return { code: findings ? CODES.FINDINGS : CODES.OK, data, human: lines.join('\n') };
  } finally {
    ctx.db.close();
  }
}

async function simulateMerge(cwd: string, head: string, other: TaskRow): Promise<boolean> {
  const tmpBase = await mkdtemp(join(tmpdir(), 'acorde-check-'));
  const tmpWt = join(tmpBase, 'wt');
  try {
    await git(['worktree', 'add', '--detach', tmpWt, head], { cwd });
    try {
      await git(['merge', '--no-commit', '--no-ff', other.branch], { cwd: tmpWt });
      return true;
    } catch (err) {
      if (!(err instanceof GitError)) throw err;
      return false;
    }
  } finally {
    try {
      await git(['worktree', 'remove', '--force', tmpWt], { cwd });
    } catch {
      /* best effort */
    }
    await rm(tmpBase, { recursive: true, force: true });
  }
}
