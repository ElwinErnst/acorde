import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRepo, acorde, type Repo } from './helpers/fixtures.ts';

async function initRepo(): Promise<Repo> {
  const repo = await makeRepo();
  const r = await acorde(['init', '--test-command', 'true', '--json'], { cwd: repo.dir });
  assert.equal(r.code, 0, r.stderr);
  return repo;
}

test('a positional equal to --json survives after the -- separator', async () => {
  const repo = await initRepo();
  try {
    // "--json" after "--" is the intent, not the flag: human output, slug "json"
    const r = await acorde(['start', '--touches', 'src/**', '--', '--json'], { cwd: repo.dir });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /task json-[0-9a-f]{4} started/);
  } finally {
    await repo.cleanup();
  }
});

test('--json before -- is still the flag while --json after -- stays positional', async () => {
  const repo = await initRepo();
  try {
    const r = await acorde(['start', '--touches', 'src/**', '--json', '--', '--json'], {
      cwd: repo.dir,
    });
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.ok, true);
    assert.match(out.task_id, /^json-[0-9a-f]{4}$/);
  } finally {
    await repo.cleanup();
  }
});

test('--json as a flag keeps working in every position outside --', async () => {
  const repo = await initRepo();
  try {
    // after positionals and other flags
    const tail = await acorde(['start', 'hola mundo', '--touches', 'src/**', '--json'], {
      cwd: repo.dir,
    });
    assert.equal(tail.code, 0, tail.stderr);
    assert.equal(JSON.parse(tail.stdout).ok, true);
    // between the command and its flags
    const head = await acorde(['init', '--json', '--test-command', 'true'], { cwd: repo.dir });
    assert.equal(head.code, 0, head.stderr);
    assert.equal(JSON.parse(head.stdout).ok, true);
  } finally {
    await repo.cleanup();
  }
});
