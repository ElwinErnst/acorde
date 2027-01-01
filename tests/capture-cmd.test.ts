import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRepo, writeAndCommit, acorde } from './helpers/fixtures.ts';

// User-supplied capture command (runs with shell, reads the file content on
// stdin): prints the `def <symbol>(...)` line when ACORDE_SYMBOL matches.
// grep exits non-zero on no match → acorde treats the symbol as not found.
const GREP_CMD = 'grep "^def $ACORDE_SYMBOL("';

const PY_V1 = 'def price(n: int) -> float:\n    return n * 1.21\n';
const PY_V2 = 'def price(n: int, tax: float) -> float:\n    return n * (1 + tax)\n';
const SIG_V1 = 'def price(n: int) -> float:';
const SIG_V2 = 'def price(n: int, tax: float) -> float:';

test('init --capture-cmd stores the command and reports it in the JSON output', async () => {
  const repo = await makeRepo();
  try {
    const r = await acorde(
      ['init', '--test-command', 'true', '--capture-cmd', GREP_CMD, '--json'],
      { cwd: repo.dir },
    );
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.capture_cmd, GREP_CMD);
  } finally {
    await repo.cleanup();
  }
});

test('init without --capture-cmd stays byte-identical: exact JSON keys pinned', async () => {
  const repo = await makeRepo();
  try {
    const r = await acorde(['init', '--test-command', 'true', '--json'], { cwd: repo.dir });
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    // exact keys, in order — capture_cmd must be absent (not null) when unset
    assert.deepEqual(Object.keys(out), ['ok', 'code', 'common_dir', 'main_branch', 'test_command']);
  } finally {
    await repo.cleanup();
  }
});

test('start --assumes on a .py file captures via the command; landed note carries the assume', async () => {
  const repo = await makeRepo();
  try {
    await writeAndCommit(repo.dir, 'api.py', PY_V1, 'feat: python api');
    await acorde(['init', '--test-command', 'true', '--capture-cmd', GREP_CMD, '--json'], {
      cwd: repo.dir,
    });
    const start = await acorde(
      ['start', 'use price', '--assumes', 'api.py#price', '--json'],
      { cwd: repo.dir },
    );
    assert.equal(start.code, 0, start.stdout + start.stderr);
    const t = JSON.parse(start.stdout);

    await writeAndCommit(t.worktree_path, 'consumer.py', 'from api import price\n', 'feat: consumer');
    const land = await acorde(['land', '--json'], { cwd: t.worktree_path });
    assert.equal(land.code, 0, land.stdout + land.stderr);
    const newMain = JSON.parse(land.stdout).new_main;

    const note = JSON.parse(
      await repo.git(['notes', '--ref', 'refs/notes/acorde', 'show', newMain]),
    );
    assert.deepEqual(note.assumes, [
      { file: 'api.py', symbol: 'price', signature_at_start: SIG_V1, signature_at_land: SIG_V1 },
    ]);
  } finally {
    await repo.cleanup();
  }
});

test('unknown python symbol at start → exit 1 with the same message shape as TS', async () => {
  const repo = await makeRepo();
  try {
    await writeAndCommit(repo.dir, 'api.py', PY_V1, 'feat: python api');
    await acorde(['init', '--test-command', 'true', '--capture-cmd', GREP_CMD, '--json'], {
      cwd: repo.dir,
    });
    const r = await acorde(['start', 'use nope', '--assumes', 'api.py#nope'], { cwd: repo.dir });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /cannot assume api\.py#nope/);
    assert.match(r.stderr, /not an export of api\.py/);
  } finally {
    await repo.cleanup();
  }
});

test('caso B for Python: def signature changes on main after start → land exits 3 with both signatures', async () => {
  const repo = await makeRepo();
  try {
    await writeAndCommit(repo.dir, 'api.py', PY_V1, 'feat: python api');
    await acorde(['init', '--test-command', 'true', '--capture-cmd', GREP_CMD, '--json'], {
      cwd: repo.dir,
    });
    const t1 = JSON.parse(
      (await acorde(['start', 'cambiar price', '--touches', 'api.py', '--json'], { cwd: repo.dir }))
        .stdout,
    );
    const t2 = JSON.parse(
      (
        await acorde(
          ['start', 'usar price', '--touches', 'consumer.py', '--assumes', 'api.py#price', '--json'],
          { cwd: repo.dir },
        )
      ).stdout,
    );

    // t1 changes the python contract and lands
    await writeAndCommit(t1.worktree_path, 'api.py', PY_V2, 'feat: price takes tax');
    const land1 = await acorde(['land', '--json'], { cwd: t1.worktree_path });
    assert.equal(land1.code, 0, land1.stdout + land1.stderr);

    // t2 assumed the old contract in another file: Git would merge clean
    await writeAndCommit(
      t2.worktree_path,
      'consumer.py',
      'from api import price\ntotal = price(100)\n',
      'feat: consumer uses old price',
    );
    const mainBefore = (await repo.git(['rev-parse', 'main'])).trim();
    const land2 = await acorde(['land', '--json'], { cwd: t2.worktree_path });
    assert.equal(land2.code, 3, land2.stdout + land2.stderr);
    const out = JSON.parse(land2.stdout);
    assert.equal(out.ok, false);
    assert.equal(out.reason, 'broken_contract');
    assert.deepEqual(out.broken_contracts, [
      { file: 'api.py', symbol: 'price', signature_at_start: SIG_V1, signature_now: SIG_V2 },
    ]);
    assert.equal((await repo.git(['rev-parse', 'main'])).trim(), mainBefore); // main intact
  } finally {
    await repo.cleanup();
  }
});

test('capture command failure (non-zero exit) → symbol not found at start, never a crash', async () => {
  const repo = await makeRepo();
  try {
    await writeAndCommit(repo.dir, 'api.py', PY_V1, 'feat: python api');
    await acorde(['init', '--test-command', 'true', '--capture-cmd', 'exit 7', '--json'], {
      cwd: repo.dir,
    });
    const r = await acorde(['start', 'use price', '--assumes', 'api.py#price'], { cwd: repo.dir });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /cannot assume api\.py#price/);
  } finally {
    await repo.cleanup();
  }
});

test('capture command gets ACORDE_FILE, ACORDE_SYMBOL, ACORDE_COMMIT in its env', async () => {
  const repo = await makeRepo();
  try {
    await writeAndCommit(repo.dir, 'api.py', PY_V1, 'feat: python api');
    await acorde(
      [
        'init',
        '--test-command',
        'true',
        '--capture-cmd',
        'printf \'%s %s %s\' "$ACORDE_FILE" "$ACORDE_SYMBOL" "$ACORDE_COMMIT"',
        '--json',
      ],
      { cwd: repo.dir },
    );
    const start = await acorde(
      ['start', 'use price', '--assumes', 'api.py#price', '--json'],
      { cwd: repo.dir },
    );
    assert.equal(start.code, 0, start.stdout + start.stderr);
    const t = JSON.parse(start.stdout);

    await writeAndCommit(t.worktree_path, 'consumer.py', 'from api import price\n', 'feat: consumer');
    const land = await acorde(['land', '--json'], { cwd: t.worktree_path });
    assert.equal(land.code, 0, land.stdout + land.stderr);
    const note = JSON.parse(
      await repo.git(['notes', '--ref', 'refs/notes/acorde', 'show', JSON.parse(land.stdout).new_main]),
    );
    assert.equal(note.assumes[0].signature_at_start, `api.py price ${t.base_commit}`);
  } finally {
    await repo.cleanup();
  }
});

test('TS files never reach the capture command: builtin TS signature wins', async () => {
  const repo = await makeRepo(); // brings src/contract.ts: price(n: number): number
  try {
    await acorde(['init', '--test-command', 'true', '--capture-cmd', 'echo garbage', '--json'], {
      cwd: repo.dir,
    });
    const start = await acorde(
      ['start', 'use ts price', '--assumes', 'src/contract.ts#price', '--json'],
      { cwd: repo.dir },
    );
    assert.equal(start.code, 0, start.stdout + start.stderr);
    const t = JSON.parse(start.stdout);

    await writeAndCommit(
      t.worktree_path,
      'src/consumer.ts',
      'import { price } from "./contract.ts";\nexport const total: number = price(100) + 1;\n',
      'feat: consumer',
    );
    const land = await acorde(['land', '--json'], { cwd: t.worktree_path });
    assert.equal(land.code, 0, land.stdout + land.stderr);
    const note = JSON.parse(
      await repo.git(['notes', '--ref', 'refs/notes/acorde', 'show', JSON.parse(land.stdout).new_main]),
    );
    const sig = note.assumes[0].signature_at_start;
    assert.notEqual(sig, 'garbage');
    assert.match(sig, /value:/); // the builtin TypeScript capturer's shape
  } finally {
    await repo.cleanup();
  }
});
