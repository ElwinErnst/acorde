import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { makeRepo, acorde } from './helpers/fixtures.ts';

test('init stores config, creates the shared db and is idempotent', async () => {
  const repo = await makeRepo();
  try {
    const r = await acorde(['init', '--test-command', 'true', '--json'], { cwd: repo.dir });
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.code, 0);
    assert.equal(out.main_branch, 'main');
    assert.equal(out.test_command, 'true');
    assert.ok(existsSync(join(repo.dir, '.git', 'acorde', 'acorde.db')));

    const again = await acorde(['init', '--test-command', 'npm test', '--json'], {
      cwd: repo.dir,
    });
    assert.equal(again.code, 0);
    assert.equal(JSON.parse(again.stdout).test_command, 'npm test');
  } finally {
    await repo.cleanup();
  }
});

test('any command without init fails with code 1 pointing at acorde init', async () => {
  const repo = await makeRepo();
  try {
    const r = await acorde(['status'], { cwd: repo.dir });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /acorde init/);
  } finally {
    await repo.cleanup();
  }
});

test('unknown command fails with code 1 and usage', async () => {
  const repo = await makeRepo();
  try {
    const r = await acorde(['frobnicate'], { cwd: repo.dir });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /unknown command/);
  } finally {
    await repo.cleanup();
  }
});

test('init human output prints the agents snippet', async () => {
  const repo = await makeRepo();
  try {
    const r = await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    assert.equal(r.code, 0);
    assert.match(r.stdout, /acorde start/);
    assert.match(r.stdout, /acorde land/);
  } finally {
    await repo.cleanup();
  }
});

test('init without --test-command fails with code 1', async () => {
  const repo = await makeRepo();
  try {
    const r = await acorde(['init'], { cwd: repo.dir });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /--test-command/);
  } finally {
    await repo.cleanup();
  }
});
