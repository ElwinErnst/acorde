import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileP = promisify(execFile);
export const CLI_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'cli.ts');
const CLI = CLI_PATH;

export interface Repo {
  dir: string;
  git: (args: string[]) => Promise<string>;
  cleanup: () => Promise<void>;
}

export function gitIn(dir: string): (args: string[]) => Promise<string> {
  return async (args: string[]) =>
    (await execFileP('git', args, { cwd: dir, maxBuffer: 10 * 1024 * 1024 })).stdout;
}

export async function makeRepo(): Promise<Repo> {
  const dir = await mkdtemp(join(tmpdir(), 'acorde-test-'));
  const git = gitIn(dir);
  await git(['init', '-b', 'main']);
  await git(['config', 'user.email', 'test@example.com']);
  await git(['config', 'user.name', 'Test']);
  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(
    join(dir, 'src', 'contract.ts'),
    'export function price(n: number): number {\n  return n * 1.21;\n}\n',
  );
  await git(['add', '.']);
  await git(['commit', '-m', 'init']);
  const cleanup = async (): Promise<void> => {
    // remove this repo's worktrees too (they live outside dir) so test runs
    // never accumulate leftovers in the shared tmp acorde-worktrees dir
    try {
      const list = (await git(['worktree', 'list', '--porcelain'])).split('\n');
      const paths = list
        .filter((l) => l.startsWith('worktree '))
        .map((l) => l.slice('worktree '.length))
        .filter((p) => p !== dir);
      for (const p of paths) await rm(p, { recursive: true, force: true });
    } catch {
      /* repo may already be unusable; still remove dir */
    }
    await rm(dir, { recursive: true, force: true });
  };
  return { dir, git, cleanup };
}

export async function writeAndCommit(
  dir: string,
  file: string,
  content: string,
  msg: string,
): Promise<void> {
  const path = join(dir, file);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
  const git = gitIn(dir);
  await git(['add', '.']);
  await git(['commit', '-m', msg]);
}

export async function acorde(
  args: string[],
  opts: { cwd: string },
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((res) => {
    execFile(
      process.execPath,
      [CLI, ...args],
      { cwd: opts.cwd, maxBuffer: 10 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code =
          err && typeof (err as NodeJS.ErrnoException).code === 'number'
            ? ((err as NodeJS.ErrnoException).code as unknown as number)
            : err
              ? 1
              : 0;
        res({ code, stdout, stderr });
      },
    );
  });
}
