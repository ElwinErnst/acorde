import { spawn } from 'node:child_process';
import { git, GitError } from '../git.ts';
import type { CaptureOpts, ContractCapture } from './types.ts';

// Escape hatch: a user-supplied command signs symbols of languages the builtin
// capturers do not handle. Acorde extracts the file content at the commit and
// pipes it to the command's stdin with ACORDE_FILE / ACORDE_SYMBOL /
// ACORDE_COMMIT in the env; trimmed stdout is the signature, empty stdout or a
// non-zero exit means "symbol not found" (null). See odd/tasks/agent-native-v04.md S2.
export function cmdCapture(command: string): ContractCapture {
  return {
    // The resolver consults this capturer only after the builtin TypeScript
    // capturer declined the file, so everything that reaches it is claimed.
    handles: () => true,

    async captureSignature(opts: CaptureOpts): Promise<string | null> {
      let content: string;
      try {
        content = (await git(['show', `${opts.commit}:${opts.file}`], { cwd: opts.repoDir })).stdout;
      } catch (err) {
        if (err instanceof GitError) return null; // file absent at that commit
        throw err;
      }
      return runCaptureCmd(command, content, opts);
    },
  };
}

function runCaptureCmd(
  command: string,
  content: string,
  opts: CaptureOpts,
): Promise<string | null> {
  return new Promise((resolve) => {
    // capture_cmd is the user's own shell command — same trust model as
    // test_command in land.ts (the only places shell=true is allowed)
    const child = spawn(command, {
      shell: true,
      cwd: opts.repoDir,
      stdio: ['pipe', 'pipe', 'ignore'],
      env: {
        ...process.env,
        ACORDE_FILE: opts.file,
        ACORDE_SYMBOL: opts.symbol,
        ACORDE_COMMIT: opts.commit,
      },
    });
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      out += chunk;
    });
    // the command may exit without reading stdin (EPIPE) — not a failure
    child.stdin.on('error', () => {});
    // spawn failure (e.g. no shell) = symbol not found, never a crash
    child.on('error', () => resolve(null));
    child.on('close', (code) => {
      if (code !== 0) return resolve(null);
      const signature = out.trim();
      resolve(signature === '' ? null : signature);
    });
    child.stdin.end(content);
  });
}
