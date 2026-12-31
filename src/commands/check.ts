import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git, GitError } from '../git.ts';
import { matchGlob } from '../glob.ts';
import { changedFiles } from '../diff.ts';
import { captureSignature, changedExportedSymbols } from '../symbols.ts';
import { CODES } from '../codes.ts';
import { UsageError } from '../errors.ts';
import { requireInit, type Result } from './types.ts';

const CODE_FILE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

interface OtherTask {
  id: string;
  intent: string;
  branch: string;
  worktree_path: string;
  base_commit: string;
}

export async function runCheck(_argv: string[], cwd: string): Promise<Result> {
  const ctx = await requireInit(cwd);
  try {
    const branch = (await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd })).stdout.trim();
    const task = ctx.db
      .prepare(
        "SELECT id, intent, branch, base_commit FROM tasks WHERE branch = ? AND status = 'active'",
      )
      .get(branch) as { id: string; base_commit: string } | undefined;
    if (!task) {
      throw new UsageError(`no active acorde task for branch ${branch} — run check inside a task worktree`);
    }
    const head = (await git(['rev-parse', 'HEAD'], { cwd })).stdout.trim();
    const myFiles = await changedFiles(cwd, task.base_commit);
    const myTouches = (
      ctx.db.prepare('SELECT glob FROM touches WHERE task_id = ?').all(task.id) as Array<{
        glob: string;
      }>
    ).map((r) => r.glob);
    const myAssumes = ctx.db
      .prepare('SELECT file, symbol, signature_at_start FROM assumes WHERE task_id = ?')
      .all(task.id) as Array<{ file: string; symbol: string; signature_at_start: string }>;
    const others = ctx.db
      .prepare(
        "SELECT id, intent, branch, worktree_path, base_commit FROM tasks WHERE status = 'active' AND id <> ?",
      )
      .all(task.id) as unknown as OtherTask[];

    // declared vs real: files I changed that no declared glob covers
    const outOfScope =
      myTouches.length === 0
        ? []
        : myFiles.filter((f) => !myTouches.some((g) => matchGlob(g, f)));

    // overlaps: same real file changed by another active task, or inside its declared scope
    const overlaps: Array<{ file: string; other_task: string }> = [];
    const otherChanged = new Map<string, string[]>();
    for (const other of others) {
      let files: string[] = [];
      try {
        files = await changedFiles(other.worktree_path, other.base_commit);
      } catch {
        /* their worktree may be gone; skip real-diff overlap for it */
      }
      otherChanged.set(other.id, files);
      const otherTouches = (
        ctx.db.prepare('SELECT glob FROM touches WHERE task_id = ?').all(other.id) as Array<{
          glob: string;
        }>
      ).map((r) => r.glob);
      for (const f of myFiles) {
        if (files.includes(f) || otherTouches.some((g) => matchGlob(g, f))) {
          overlaps.push({ file: f, other_task: other.id });
        }
      }
    }

    // contract auto-detection (warnings, never a block)
    const contractWarnings: Array<{
      type: 'assumed-changed' | 'i-broke-others';
      file: string;
      symbol: string;
      other_task: string;
    }> = [];
    for (const other of others) {
      // (a) something I assumed changed on their still-unlanded branch
      for (const a of myAssumes) {
        if (!(otherChanged.get(other.id) ?? []).includes(a.file)) continue;
        const theirs = await captureSignature({
          repoDir: cwd,
          commit: other.branch,
          file: a.file,
          symbol: a.symbol,
        });
        if (theirs !== a.signature_at_start) {
          contractWarnings.push({
            type: 'assumed-changed',
            file: a.file,
            symbol: a.symbol,
            other_task: other.id,
          });
        }
      }
    }
    // (b) I changed an exported symbol another active task assumes or scopes
    for (const f of myFiles.filter((f) => CODE_FILE.test(f))) {
      let changed: string[] = [];
      try {
        changed = await changedExportedSymbols({
          repoDir: cwd,
          commitA: task.base_commit,
          commitB: head,
          file: f,
        });
      } catch {
        continue;
      }
      if (changed.length === 0) continue;
      for (const other of others) {
        const theirAssumes = ctx.db
          .prepare('SELECT file, symbol FROM assumes WHERE task_id = ?')
          .all(other.id) as Array<{ file: string; symbol: string }>;
        const theirTouches = (
          ctx.db.prepare('SELECT glob FROM touches WHERE task_id = ?').all(other.id) as Array<{
            glob: string;
          }>
        ).map((r) => r.glob);
        for (const symbol of changed) {
          const assumed = theirAssumes.some((a) => a.file === f && a.symbol === symbol);
          const scoped = theirTouches.some((g) => matchGlob(g, f));
          if (assumed || scoped) {
            contractWarnings.push({ type: 'i-broke-others', file: f, symbol, other_task: other.id });
          }
        }
      }
    }

    // merge simulation against each active task, in a temp worktree (theirs untouched)
    const mergeSimulations: Array<{ other_task: string; clean: boolean }> = [];
    for (const other of others) {
      const tmpBase = await mkdtemp(join(tmpdir(), 'acorde-check-'));
      const tmpWt = join(tmpBase, 'wt');
      try {
        await git(['worktree', 'add', '--detach', tmpWt, head], { cwd });
        let clean = true;
        try {
          await git(['merge', '--no-commit', '--no-ff', other.branch], { cwd: tmpWt });
        } catch (err) {
          if (!(err instanceof GitError)) throw err;
          clean = false;
        }
        mergeSimulations.push({ other_task: other.id, clean });
      } finally {
        try {
          await git(['worktree', 'remove', '--force', tmpWt], { cwd });
        } catch {
          /* best effort */
        }
        await rm(tmpBase, { recursive: true, force: true });
      }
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
