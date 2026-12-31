import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchGlob, globsOverlap } from '../src/glob.ts';

test('matchGlob supports *, ** and ?', () => {
  const cases: Array<[string, string, boolean]> = [
    ['src/*.ts', 'src/a.ts', true],
    ['src/*.ts', 'src/sub/a.ts', false],
    ['src/**', 'src/sub/a.ts', true],
    ['a?.ts', 'ab.ts', true],
    ['a?.ts', 'abc.ts', false],
    ['**/*.ts', 'deep/x.ts', true],
    ['**/*.ts', 'x.ts', true],
    ['src/contract.ts', 'src/contract.ts', true],
    ['src/contract.ts', 'src/other.ts', false],
  ];
  for (const [pattern, path, expected] of cases) {
    assert.equal(matchGlob(pattern, path), expected, `${pattern} vs ${path}`);
  }
});

test('globsOverlap detects crossing scopes', () => {
  assert.equal(globsOverlap('src/**', 'src/api.ts'), true);
  assert.equal(globsOverlap('src/api.ts', 'src/**'), true);
  assert.equal(globsOverlap('src/a.ts', 'src/a.ts'), true);
  assert.equal(globsOverlap('src/a.ts', 'src/b.ts'), false);
  assert.equal(globsOverlap('docs/**', 'src/**'), false);
});
