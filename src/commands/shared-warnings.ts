import type { DatabaseSync } from 'node:sqlite';
import { git } from '../git.ts';
import { matchGlob } from '../glob.ts';
import { changedFiles } from '../diff.ts';
import { captureSignature, changedExportedSymbols } from '../capture/index.ts';
import { referencedSymbols, type SymbolRef } from '../references.ts';
import { getMeta } from '../db.ts';

const CODE_FILE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

export interface TaskRow {
  id: string;
  intent: string;
  branch: string;
  worktree_path: string;
  base_commit: string;
}

export interface Overlap {
  file: string;
  other_task: string;
}

export interface ContractWarning {
  type: 'assumed-changed' | 'i-broke-others' | 'reference-changed';
  file: string;
  symbol: string;
  other_task: string;
}

export function activeTasks(db: DatabaseSync): TaskRow[] {
  return db
    .prepare(
      "SELECT id, intent, branch, worktree_path, base_commit FROM tasks WHERE status = 'active'",
    )
    .all() as unknown as TaskRow[];
}

export function touchesOf(db: DatabaseSync, taskId: string): string[] {
  return (
    db.prepare('SELECT glob FROM touches WHERE task_id = ?').all(taskId) as Array<{ glob: string }>
  ).map((r) => r.glob);
}

export async function taskChangedFiles(task: TaskRow, mainBranch: string): Promise<string[]> {
  try {
    // diff against main's merge-base, not the original base_commit: after the
    // task merges a landed main, main's changes are not the task's changes
    return await changedFiles(task.worktree_path, mainBranch);
  } catch {
    return []; // their worktree may be gone
  }
}

// Overlaps + contract auto-detection (always warnings, never a block) of one
// task against every other active task. gitCwd is any directory of the repo.
export async function analyzeTask(
  db: DatabaseSync,
  gitCwd: string,
  mainBranch: string,
  task: TaskRow,
  others: TaskRow[],
  myFiles: string[],
  otherFiles: Map<string, string[]>,
): Promise<{ overlaps: Overlap[]; contract_warnings: ContractWarning[] }> {
  const myAssumes = db
    .prepare('SELECT file, symbol, signature_at_start FROM assumes WHERE task_id = ?')
    .all(task.id) as Array<{ file: string; symbol: string; signature_at_start: string }>;
  const captureCmd = getMeta(db, 'capture_cmd');

  const overlaps: Overlap[] = [];
  for (const other of others) {
    const theirs = otherFiles.get(other.id) ?? [];
    const theirTouches = touchesOf(db, other.id);
    for (const f of myFiles) {
      if (theirs.includes(f) || theirTouches.some((g) => matchGlob(g, f))) {
        overlaps.push({ file: f, other_task: other.id });
      }
    }
  }

  const warnings: ContractWarning[] = [];
  // (a) something I assumed changed on another still-unlanded branch
  for (const other of others) {
    for (const a of myAssumes) {
      if (!(otherFiles.get(other.id) ?? []).includes(a.file)) continue;
      const theirSig = await captureSignature({
        repoDir: gitCwd,
        commit: other.branch,
        file: a.file,
        symbol: a.symbol,
        captureCmd,
      });
      if (theirSig !== a.signature_at_start) {
        warnings.push({ type: 'assumed-changed', file: a.file, symbol: a.symbol, other_task: other.id });
      }
    }
  }
  // (b) I changed an exported symbol that another active task assumes, scopes
  // or — without any declaration — references from its own changed code
  let mergeBase = task.base_commit;
  try {
    mergeBase = (
      await git(['merge-base', mainBranch, task.branch], { cwd: gitCwd })
    ).stdout.trim();
  } catch {
    /* fall back to the original base */
  }
  const refsCache = new Map<string, SymbolRef[]>();
  const refsOf = async (ref: string, files: string[]): Promise<SymbolRef[]> => {
    const hit = refsCache.get(ref);
    if (hit) return hit;
    const refs: SymbolRef[] = [];
    for (const f of files.filter((f) => CODE_FILE.test(f))) {
      try {
        refs.push(...(await referencedSymbols({ repoDir: gitCwd, ref, file: f })));
      } catch {
        /* an unreadable file never breaks the analysis */
      }
    }
    refsCache.set(ref, refs);
    return refs;
  };
  const references = (refs: SymbolRef[], file: string, symbol: string): boolean =>
    refs.some((r) => r.file === file && (r.symbol === symbol || r.symbol === '*'));

  for (const f of myFiles.filter((f) => CODE_FILE.test(f))) {
    let changed: string[] = [];
    try {
      changed = await changedExportedSymbols({
        repoDir: gitCwd,
        commitA: mergeBase,
        commitB: task.branch,
        file: f,
      });
    } catch {
      continue;
    }
    if (changed.length === 0) continue;
    for (const other of others) {
      const theirAssumes = db
        .prepare('SELECT file, symbol FROM assumes WHERE task_id = ?')
        .all(other.id) as Array<{ file: string; symbol: string }>;
      const theirTouches = touchesOf(db, other.id);
      const theirRefs = await refsOf(other.branch, otherFiles.get(other.id) ?? []);
      for (const symbol of changed) {
        const assumed = theirAssumes.some((a) => a.file === f && a.symbol === symbol);
        const scoped = theirTouches.some((g) => matchGlob(g, f));
        if (assumed || scoped || references(theirRefs, f, symbol)) {
          warnings.push({ type: 'i-broke-others', file: f, symbol, other_task: other.id });
        }
      }
    }
  }
  // (c) my changed code references an exported symbol another task changed —
  // the undeclared counterpart of assumed-changed (declared pairs skip it)
  const myRefs = await refsOf(task.branch, myFiles);
  if (myRefs.length > 0) {
    for (const other of others) {
      const theirCodeFiles = (otherFiles.get(other.id) ?? []).filter(
        (f) => CODE_FILE.test(f) && myRefs.some((r) => r.file === f),
      );
      if (theirCodeFiles.length === 0) continue;
      let otherBase = other.base_commit;
      try {
        otherBase = (
          await git(['merge-base', mainBranch, other.branch], { cwd: gitCwd })
        ).stdout.trim();
      } catch {
        /* fall back to the original base */
      }
      for (const f of theirCodeFiles) {
        let changed: string[] = [];
        try {
          changed = await changedExportedSymbols({
            repoDir: gitCwd,
            commitA: otherBase,
            commitB: other.branch,
            file: f,
          });
        } catch {
          continue;
        }
        for (const symbol of changed) {
          const declaredByMe = myAssumes.some((a) => a.file === f && a.symbol === symbol);
          if (!declaredByMe && references(myRefs, f, symbol)) {
            warnings.push({ type: 'reference-changed', file: f, symbol, other_task: other.id });
          }
        }
      }
    }
  }
  return { overlaps, contract_warnings: warnings };
}
