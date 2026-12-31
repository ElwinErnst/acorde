import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { git, GitError } from './git.ts';
import { UsageError } from './errors.ts';

export async function findCommonDir(cwd: string): Promise<string> {
  const { stdout } = await gitOrUsage(['rev-parse', '--git-common-dir'], cwd);
  // realpath so every worktree resolves to the identical shared path (macOS /var symlinks)
  return realpathSync(resolve(cwd, stdout.trim()));
}

export async function repoRoot(cwd: string): Promise<string> {
  const { stdout } = await gitOrUsage(['rev-parse', '--show-toplevel'], cwd);
  return realpathSync(stdout.trim());
}

async function gitOrUsage(args: string[], cwd: string): Promise<{ stdout: string }> {
  try {
    return await git(args, { cwd });
  } catch (err) {
    if (err instanceof GitError) {
      throw new UsageError(`not a git repository: ${cwd}`);
    }
    throw err;
  }
}
