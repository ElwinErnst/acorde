import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRepo } from './helpers/fixtures.ts';

test('makeRepo creates a real repo on main with an initial commit', async () => {
  const repo = await makeRepo();
  try {
    assert.equal((await repo.git(['rev-parse', '--abbrev-ref', 'HEAD'])).trim(), 'main');
    assert.match(await repo.git(['log', '--oneline']), /init/);
  } finally {
    await repo.cleanup();
  }
});
