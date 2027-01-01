import type { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { findCommonDir } from '../repo.ts';
import { openDb, getMeta } from '../db.ts';
import { UsageError } from '../errors.ts';

export interface Result {
  code: number;
  data: Record<string, unknown>;
  human: string;
}

export interface Ctx {
  db: DatabaseSync;
  commonDir: string;
  mainBranch: string;
  testCommand: string;
  /** remote configured via `init --remote <name>`; absent (not null) when unset */
  remote?: string;
  /** contract capture command via `init --capture-cmd <cmd>`; absent when unset */
  captureCmd?: string;
}

export async function requireInit(cwd: string): Promise<Ctx> {
  const commonDir = await findCommonDir(cwd);
  if (!existsSync(join(commonDir, 'acorde', 'acorde.db'))) {
    throw new UsageError('acorde is not initialized here — run `acorde init` first');
  }
  const db = openDb(commonDir);
  const mainBranch = getMeta(db, 'main_branch');
  const testCommand = getMeta(db, 'test_command');
  if (!mainBranch || !testCommand) {
    db.close();
    throw new UsageError('acorde is not initialized here — run `acorde init` first');
  }
  const remote = getMeta(db, 'remote');
  const captureCmd = getMeta(db, 'capture_cmd');
  return {
    db,
    commonDir,
    mainBranch,
    testCommand,
    ...(remote !== undefined ? { remote } : {}),
    ...(captureCmd !== undefined ? { captureCmd } : {}),
  };
}

// util.parseArgs throws TypeError on unknown/malformed flags; surface as usage errors.
export function parseFlags<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
}
