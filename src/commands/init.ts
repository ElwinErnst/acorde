import { parseArgs } from 'node:util';
import { git, GitError } from '../git.ts';
import { findCommonDir } from '../repo.ts';
import { openDb, setMeta } from '../db.ts';
import { UsageError } from '../errors.ts';
import { parseFlags, type Result } from './types.ts';

const SNIPPET = `## Acorde — parallel task coordination

Before coding:   acorde start "<what you will do>" --touches <glob...> --assumes <file#symbol...>
                 (optional: --agent <your-id> --parent-task <taskId> to record lineage;
                 run from the repo root; then work inside the printed worktree_path)
While working:   acorde check    # scope drift, overlaps, contract warnings
To merge:        acorde land     # serialized; runs tests; only advances main if they pass
Share context:   acorde sync    # push/fetch audit+context notes through the git remote
Overview:        acorde status

All commands accept --json.
Exit codes: 0 ok · 1 usage/env · 2 check findings · 3 broken contract · 4 tests failed · 5 main moved · 6 busy.`;

export async function runInit(argv: string[], cwd: string): Promise<Result> {
  const { values } = parseFlags(() =>
    parseArgs({
      args: argv,
      options: {
        'test-command': { type: 'string' },
        'main-branch': { type: 'string' },
        remote: { type: 'string' },
        'capture-cmd': { type: 'string' },
      },
      allowPositionals: false,
    }),
  );
  const testCommand = values['test-command'];
  if (!testCommand) throw new UsageError('missing required --test-command <cmd>');
  const captureCmd = values['capture-cmd'];
  const remote = values.remote;
  if (remote !== undefined) {
    try {
      await git(['remote', 'get-url', remote], { cwd });
    } catch (err) {
      if (err instanceof GitError) {
        throw new UsageError(`unknown remote "${remote}" — add it with \`git remote add\` first`);
      }
      throw err;
    }
  }
  let mainBranch = values['main-branch'];
  if (mainBranch !== undefined) {
    // an explicit --main-branch must name an existing local branch
    try {
      await git(['show-ref', '--verify', '--quiet', `refs/heads/${mainBranch}`], { cwd });
    } catch (err) {
      if (err instanceof GitError) {
        throw new UsageError(`--main-branch "${mainBranch}" is not an existing local branch`);
      }
      throw err;
    }
  } else {
    const head = (await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd })).stdout.trim();
    if (head === 'HEAD') {
      throw new UsageError('cannot infer the main branch from a detached HEAD — pass --main-branch <name>');
    }
    if (head.startsWith('acorde/')) {
      throw new UsageError(
        `refusing to record task branch "${head}" as main — run init from the main branch or pass --main-branch <name>`,
      );
    }
    mainBranch = head;
  }
  const commonDir = await findCommonDir(cwd);
  const db = openDb(commonDir);
  setMeta(db, 'test_command', testCommand);
  setMeta(db, 'main_branch', mainBranch);
  if (remote !== undefined) setMeta(db, 'remote', remote);
  if (captureCmd !== undefined) setMeta(db, 'capture_cmd', captureCmd);
  db.close();
  return {
    code: 0,
    data: {
      common_dir: commonDir,
      main_branch: mainBranch,
      test_command: testCommand,
      ...(remote !== undefined ? { remote } : {}),
      ...(captureCmd !== undefined ? { capture_cmd: captureCmd } : {}),
    },
    human: `acorde initialized (main: ${mainBranch} · tests: ${testCommand}${remote !== undefined ? ` · remote: ${remote}` : ''}${captureCmd !== undefined ? ` · capture-cmd: ${captureCmd}` : ''})\n\nPaste this into AGENTS.md / CLAUDE.md:\n\n${SNIPPET}`,
  };
}
