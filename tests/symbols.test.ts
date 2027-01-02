import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRepo, writeAndCommit, acorde } from './helpers/fixtures.ts';
import { captureSignature, changedExportedSymbols } from '../src/capture/index.ts';

const V1 = `export function price(n: number): number { return n * 1.21; }
export interface Config { retries: number; }
export const RATE = 0.21;
`;
const V2 = `export function price(n: number): { net: number; tax: number } { return { net: n, tax: n * 0.21 }; }
export interface Config { retries: number; timeout: number; }
export const RATE = 0.25;
`;

async function twoCommits() {
  const repo = await makeRepo();
  await writeAndCommit(repo.dir, 'src/api.ts', V1, 'feat: api v1');
  const c1 = (await repo.git(['rev-parse', 'HEAD'])).trim();
  await writeAndCommit(repo.dir, 'src/api.ts', V2, 'feat: api v2');
  const c2 = (await repo.git(['rev-parse', 'HEAD'])).trim();
  return { repo, c1, c2 };
}

test('captureSignature detects a changed function return type between commits', async () => {
  const { repo, c1, c2 } = await twoCommits();
  try {
    const file = 'src/api.ts';
    const s1 = await captureSignature({ repoDir: repo.dir, commit: c1, file, symbol: 'price' });
    const s2 = await captureSignature({ repoDir: repo.dir, commit: c2, file, symbol: 'price' });
    assert.ok(s1 && s2);
    assert.notEqual(s1, s2);
    // deterministic: same commit twice gives the identical string
    const again = await captureSignature({ repoDir: repo.dir, commit: c1, file, symbol: 'price' });
    assert.equal(s1, again);
  } finally {
    await repo.cleanup();
  }
});

test('captureSignature returns null for a missing symbol or file', async () => {
  const { repo, c1 } = await twoCommits();
  try {
    assert.equal(
      await captureSignature({ repoDir: repo.dir, commit: c1, file: 'src/api.ts', symbol: 'nope' }),
      null,
    );
    assert.equal(
      await captureSignature({ repoDir: repo.dir, commit: c1, file: 'src/ghost.ts', symbol: 'x' }),
      null,
    );
  } finally {
    await repo.cleanup();
  }
});

test('captureSignature detects changes in exported interface and const', async () => {
  const { repo, c1, c2 } = await twoCommits();
  try {
    const file = 'src/api.ts';
    for (const symbol of ['Config', 'RATE']) {
      const s1 = await captureSignature({ repoDir: repo.dir, commit: c1, file, symbol });
      const s2 = await captureSignature({ repoDir: repo.dir, commit: c2, file, symbol });
      assert.ok(s1 && s2, symbol);
      assert.notEqual(s1, s2, symbol);
    }
  } finally {
    await repo.cleanup();
  }
});

// Enum fixtures: Status changes between commits (value change + new member),
// Level (const enum) stays identical. E3 only reorders Status members whose
// values are explicit, so name→value pairs are unchanged but order is not.
const E1 = `export enum Status { Open = 0, Closed = 1 }
export const enum Level { Low = 'low', High = 'high' }
`;
const E2 = `export enum Status { Open = 0, Closed = 2, Archived = 3 }
export const enum Level { Low = 'low', High = 'high' }
`;
const E3 = `export enum Status { Closed = 2, Open = 0, Archived = 3 }
export const enum Level { Low = 'low', High = 'high' }
`;

async function enumCommits() {
  const repo = await makeRepo();
  await writeAndCommit(repo.dir, 'src/status.ts', E1, 'feat: enums v1');
  const c1 = (await repo.git(['rev-parse', 'HEAD'])).trim();
  await writeAndCommit(repo.dir, 'src/status.ts', E2, 'feat: enums v2');
  const c2 = (await repo.git(['rev-parse', 'HEAD'])).trim();
  await writeAndCommit(repo.dir, 'src/status.ts', E3, 'feat: enums v3 (reorder only)');
  const c3 = (await repo.git(['rev-parse', 'HEAD'])).trim();
  return { repo, c1, c2, c3 };
}

test('captureSignature signs an exported enum and detects member changes', async () => {
  const { repo, c1, c2, c3 } = await enumCommits();
  try {
    const file = 'src/status.ts';
    const s1 = await captureSignature({ repoDir: repo.dir, commit: c1, file, symbol: 'Status' });
    const s2 = await captureSignature({ repoDir: repo.dir, commit: c2, file, symbol: 'Status' });
    assert.ok(s1, 'enum must produce a non-empty signature');
    assert.ok(s2);
    assert.notEqual(s1, s2);
    // reordering members with explicit values still changes the signature
    const s3 = await captureSignature({ repoDir: repo.dir, commit: c3, file, symbol: 'Status' });
    assert.ok(s3);
    assert.notEqual(s2, s3);
    // deterministic: same commit twice gives the identical string
    const again = await captureSignature({ repoDir: repo.dir, commit: c1, file, symbol: 'Status' });
    assert.equal(s1, again);
  } finally {
    await repo.cleanup();
  }
});

test('captureSignature signs a const enum and keeps it stable when unchanged', async () => {
  const { repo, c1, c2 } = await enumCommits();
  try {
    const file = 'src/status.ts';
    const l1 = await captureSignature({ repoDir: repo.dir, commit: c1, file, symbol: 'Level' });
    const l2 = await captureSignature({ repoDir: repo.dir, commit: c2, file, symbol: 'Level' });
    assert.ok(l1, 'const enum must produce a non-empty signature');
    assert.equal(l1, l2);
    const changed = await changedExportedSymbols({ repoDir: repo.dir, commitA: c1, commitB: c2, file });
    assert.deepEqual(changed.sort(), ['Status']);
  } finally {
    await repo.cleanup();
  }
});

test('start accepts --assumes on an exported enum', async () => {
  const repo = await makeRepo();
  try {
    await writeAndCommit(repo.dir, 'src/status.ts', E1, 'feat: enums v1');
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const r = await acorde(
      ['start', 'usar Status', '--assumes', 'src/status.ts#Status', '--json'],
      { cwd: repo.dir },
    );
    assert.equal(r.code, 0, r.stderr);
  } finally {
    await repo.cleanup();
  }
});

test('changedExportedSymbols lists every changed export and none when equal', async () => {
  const { repo, c1, c2 } = await twoCommits();
  try {
    const file = 'src/api.ts';
    const changed = await changedExportedSymbols({ repoDir: repo.dir, commitA: c1, commitB: c2, file });
    assert.deepEqual(changed.sort(), ['Config', 'RATE', 'price']);
    const same = await changedExportedSymbols({ repoDir: repo.dir, commitA: c1, commitB: c1, file });
    assert.deepEqual(same, []);
  } finally {
    await repo.cleanup();
  }
});
