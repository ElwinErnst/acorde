import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRepo } from './helpers/fixtures.ts';
import { git, GitError } from '../src/git.ts';

test('git runs with array args and returns stdout', async () => {
  const repo = await makeRepo();
  try {
    const { stdout } = await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repo.dir });
    assert.equal(stdout, 'main\n');
  } finally {
    await repo.cleanup();
  }
});

test('git rejects with GitError carrying stderr on failure', async () => {
  const repo = await makeRepo();
  try {
    await assert.rejects(
      git(['rev-parse', '--verify', 'nope'], { cwd: repo.dir }),
      (err: unknown) =>
        err instanceof GitError && err.stderr.length > 0 && err.exitCode !== 0,
    );
  } finally {
    await repo.cleanup();
  }
});

test('git passes args with spaces intact (never a shell string)', async () => {
  const repo = await makeRepo();
  try {
    await git(['commit', '--allow-empty', '-m', 'dos palabras'], { cwd: repo.dir });
    const { stdout } = await git(['log', '-1', '--format=%s'], { cwd: repo.dir });
    assert.equal(stdout.trim(), 'dos palabras');
  } finally {
    await repo.cleanup();
  }
});
