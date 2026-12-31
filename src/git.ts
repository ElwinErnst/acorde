import { execFile } from 'node:child_process';

export class GitError extends Error {
  exitCode: number;
  stderr: string;

  constructor(message: string, exitCode: number, stderr: string) {
    super(message);
    this.name = 'GitError';
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

export function git(args: string[], opts: { cwd: string }): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      { cwd: opts.cwd, maxBuffer: 10 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const exitCode = typeof err.code === 'number' ? err.code : -1;
          reject(
            new GitError(`git ${args.join(' ')} failed: ${stderr || err.message}`, exitCode, stderr),
          );
        } else {
          resolve({ stdout });
        }
      },
    );
  });
}
