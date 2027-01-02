import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acorde } from './helpers/fixtures.ts';
import { findCommonDir } from '../src/repo.ts';
import { GitError } from '../src/git.ts';

test('a plain non-repo directory still reports "not a git repository"', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acorde-norepo-'));
  try {
    const r = await acorde(['status'], { cwd: dir });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /not a git repository/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a different git failure surfaces its own stderr, not "not a git repository"', async () => {
  // a malformed .git file makes rev-parse fail with "invalid gitfile format",
  // a GitError that is NOT the not-a-repo case and must keep its own message
  const dir = await mkdtemp(join(tmpdir(), 'acorde-badgitfile-'));
  try {
    await writeFile(join(dir, '.git'), 'garbage\n');
    const r = await acorde(['status'], { cwd: dir });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /invalid gitfile format/);
    assert.doesNotMatch(r.stderr, /not a git repository/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('findCommonDir propagates a non-repo GitError unchanged when git itself cannot run', async () => {
  // a nonexistent cwd makes execFile fail before git can answer: that GitError
  // carries no "not a git repository" stderr and must propagate as GitError
  await assert.rejects(
    findCommonDir('/nonexistent/acorde-no-such-dir'),
    (err: unknown) => err instanceof GitError,
  );
});
