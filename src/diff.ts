import { git } from './git.ts';

// Files the task really changed: committed since base plus anything dirty/staged.
export async function changedFiles(repoDir: string, baseCommit: string): Promise<string[]> {
  const committed = (await git(['diff', '--name-only', `${baseCommit}...HEAD`], { cwd: repoDir }))
    .stdout.split('\n')
    .filter(Boolean);
  const dirty = (await git(['status', '--porcelain'], { cwd: repoDir })).stdout
    .split('\n')
    .filter(Boolean)
    .map((l) => l.slice(3).split(' -> ').pop() as string);
  return [...new Set([...committed, ...dirty])];
}
