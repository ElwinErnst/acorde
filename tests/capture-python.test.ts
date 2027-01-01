import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pythonCapture } from '../src/capture/python.ts';
import { makeRepo, writeAndCommit, acorde, gitIn } from './helpers/fixtures.ts';

// The python capturer is an OPTIONAL plugin: these tests only run when the
// tree-sitter wasm stack is installed (devDependencies, so `npm test` and CI
// exercise it). Without it the capturer must report handles() === false and
// the suite must still pass — hence the skip, which probes the dependency
// directly (not through pythonCapture) so a broken capturer cannot hide
// behind its own "unavailable" answer.
const req = createRequire(import.meta.url);
let depsInstalled = true;
try {
  req.resolve('web-tree-sitter');
  req.resolve('tree-sitter-python/tree-sitter-python.wasm');
} catch {
  depsInstalled = false;
}
const skip = depsInstalled
  ? false
  : 'web-tree-sitter / tree-sitter-python not installed — python capturer tests skipped';

const PY_V1 = 'def price(n: int) -> dict:\n    return {"net": n}\n';

async function headCommit(dir: string): Promise<string> {
  return (await gitIn(dir)(['rev-parse', 'HEAD'])).trim();
}

test('python: non-.py files are never handled', () => {
  assert.equal(pythonCapture.handles('src/contract.ts'), false);
  assert.equal(pythonCapture.handles('script.pyc'), false);
});

test('python: .py files are handled when the dependency is installed', { skip }, () => {
  assert.equal(pythonCapture.handles('api.py'), true);
});

test('python: def signature round-trip at a commit', { skip }, async () => {
  const repo = await makeRepo();
  try {
    await writeAndCommit(repo.dir, 'api.py', PY_V1, 'feat: price');
    const commit = await headCommit(repo.dir);
    const sig = await pythonCapture.captureSignature({
      repoDir: repo.dir,
      commit,
      file: 'api.py',
      symbol: 'price',
    });
    assert.equal(sig, 'def price(n: int) -> dict');
  } finally {
    await repo.cleanup();
  }
});

test('python: signature changes on contract change, not on formatting', { skip }, async () => {
  const repo = await makeRepo();
  try {
    await writeAndCommit(repo.dir, 'api.py', PY_V1, 'v1');
    const c1 = await headCommit(repo.dir);

    // real contract change: new parameter + changed return annotation
    await writeAndCommit(
      repo.dir,
      'api.py',
      'def price(n: int, tax: float) -> float:\n    return n * tax\n',
      'v2: contract change',
    );
    const c2 = await headCommit(repo.dir);

    // formatting-only change: extra spaces in the header, re-indented body
    await writeAndCommit(
      repo.dir,
      'api.py',
      'def price(n: int)  ->   dict :\n        return {"net": n}\n',
      'v3: formatting only',
    );
    const c3 = await headCommit(repo.dir);

    const at = (commit: string) =>
      pythonCapture.captureSignature({ repoDir: repo.dir, commit, file: 'api.py', symbol: 'price' });
    const s1 = await at(c1);
    const s2 = await at(c2);
    const s3 = await at(c3);
    assert.equal(s1, 'def price(n: int) -> dict');
    assert.notEqual(s2, s1);
    assert.equal(s3, s1);
  } finally {
    await repo.cleanup();
  }
});

test('python: class signature = header + direct def headers, sorted', { skip }, async () => {
  const repo = await makeRepo();
  try {
    await writeAndCommit(
      repo.dir,
      'store.py',
      [
        'class Store(Base):',
        '    rate = 0.21',
        '    def total(self, n: int) -> float:',
        '        return n * self.rate',
        '    @staticmethod',
        '    def make() -> "Store":',
        '        return Store()',
        '    async def flush(self):',
        '        pass',
        '',
      ].join('\n'),
      'feat: store',
    );
    const commit = await headCommit(repo.dir);
    const sig = await pythonCapture.captureSignature({
      repoDir: repo.dir,
      commit,
      file: 'store.py',
      symbol: 'Store',
    });
    assert.equal(
      sig,
      'class Store(Base); async def flush(self); def make() -> "Store"; def total(self, n: int) -> float',
    );
  } finally {
    await repo.cleanup();
  }
});

test('python: decorated def → def header only; top-level assignment → its line', { skip }, async () => {
  const repo = await makeRepo();
  try {
    await writeAndCommit(
      repo.dir,
      'api.py',
      '@cache\ndef price(n: int) -> dict:\n    return {}\n\nRATE = 0.21\n',
      'feat: decorated + const',
    );
    const commit = await headCommit(repo.dir);
    const at = (symbol: string) =>
      pythonCapture.captureSignature({ repoDir: repo.dir, commit, file: 'api.py', symbol });
    assert.equal(await at('price'), 'def price(n: int) -> dict');
    assert.equal(await at('RATE'), 'RATE = 0.21');
  } finally {
    await repo.cleanup();
  }
});

test('python: symbol not at top level → null; file absent at commit → null', { skip }, async () => {
  const repo = await makeRepo();
  try {
    await writeAndCommit(
      repo.dir,
      'api.py',
      'def outer():\n    def inner(x: int) -> int:\n        return x\n    return inner\n',
      'feat: nested',
    );
    const commit = await headCommit(repo.dir);
    const at = (file: string, symbol: string) =>
      pythonCapture.captureSignature({ repoDir: repo.dir, commit, file, symbol });
    assert.equal(await at('api.py', 'inner'), null); // nested, not top level
    assert.equal(await at('api.py', 'missing'), null); // no such symbol
    assert.equal(await at('gone.py', 'price'), null); // file absent at commit
  } finally {
    await repo.cleanup();
  }
});

test('python e2e: --assumes api.py#price validates at start and gates land (code 3)', { skip }, async () => {
  const repo = await makeRepo();
  try {
    await writeAndCommit(repo.dir, 'api.py', PY_V1, 'feat: python contract');
    const init = await acorde(['init', '--test-command', 'true', '--json'], { cwd: repo.dir });
    assert.equal(init.code, 0, init.stderr);

    const t1 = JSON.parse(
      (
        await acorde(['start', 'cambiar price', '--touches', 'api.py', '--json'], { cwd: repo.dir })
      ).stdout,
    );
    const start2 = await acorde(
      ['start', 'usar price', '--touches', 'consumer.py', '--assumes', 'api.py#price', '--json'],
      { cwd: repo.dir },
    );
    assert.equal(start2.code, 0, start2.stdout + start2.stderr); // validated via the plugin
    const t2 = JSON.parse(start2.stdout);

    // t1 changes the python contract and lands
    await writeAndCommit(
      t1.worktree_path,
      'api.py',
      'def price(n: int, tax: float) -> float:\n    return n * tax\n',
      'feat: price takes tax',
    );
    const land1 = await acorde(['land', '--json'], { cwd: t1.worktree_path });
    assert.equal(land1.code, 0, land1.stdout + land1.stderr);

    // t2 wrote a consumer of the OLD contract in another file: Git merges clean,
    // only the contract gate can catch it
    await writeAndCommit(
      t2.worktree_path,
      'consumer.py',
      'from api import price\n\ntotal = price(100)["net"] + 1\n',
      'feat: consumer of old price',
    );
    const land2 = await acorde(['land', '--json'], { cwd: t2.worktree_path });
    assert.equal(land2.code, 3, land2.stdout + land2.stderr);
    const out = JSON.parse(land2.stdout);
    assert.equal(out.ok, false);
    assert.equal(out.broken_contracts[0].file, 'api.py');
    assert.equal(out.broken_contracts[0].symbol, 'price');
    assert.equal(out.broken_contracts[0].signature_at_start, 'def price(n: int) -> dict');
    assert.equal(out.broken_contracts[0].signature_now, 'def price(n: int, tax: float) -> float');
  } finally {
    await repo.cleanup();
  }
});

test('python: unsupported start error unchanged when symbol is not assumable', { skip }, async () => {
  const repo = await makeRepo();
  try {
    await writeAndCommit(repo.dir, 'api.py', PY_V1, 'feat: python contract');
    await acorde(['init', '--test-command', 'true', '--json'], { cwd: repo.dir });
    const bad = await acorde(
      ['start', 'usar nada', '--assumes', 'api.py#missing', '--json'],
      { cwd: repo.dir },
    );
    assert.notEqual(bad.code, 0);
    const out = JSON.parse(bad.stdout);
    assert.equal(out.ok, false);
    assert.match(out.error, /cannot assume api\.py#missing/);
  } finally {
    await repo.cleanup();
  }
});
