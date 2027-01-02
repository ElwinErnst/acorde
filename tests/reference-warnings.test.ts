import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRepo, acorde, writeAndCommit } from './helpers/fixtures.ts';

async function startTask(repoDir: string, intent: string, extra: string[] = []) {
  const r = await acorde(['start', intent, '--json', ...extra], { cwd: repoDir });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  return JSON.parse(r.stdout) as { task_id: string; worktree_path: string; branch: string };
}

const NEW_CONTRACT =
  'export function price(n: number): { net: number; tax: number } {\n  return { net: n, tax: n * 0.21 };\n}\n';

test('check warns reference-changed and i-broke-others with no --assumes involved', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const t1 = await startTask(repo.dir, 'cambiar contrato', ['--touches', 'src/contract.ts']);
    const t2 = await startTask(repo.dir, 'usar contrato', ['--touches', 'src/consumer.ts']);
    await writeAndCommit(t1.worktree_path, 'src/contract.ts', NEW_CONTRACT, 'feat: breakdown');
    await writeAndCommit(
      t2.worktree_path,
      'src/consumer.ts',
      "import { price } from './contract.ts';\nexport const total = price(100);\n",
      'feat: consumer',
    );

    // consumer side: t2 never declared price, but its changed code imports it
    const r2 = await acorde(['check', '--json'], { cwd: t2.worktree_path });
    assert.equal(r2.code, 2);
    const out2 = JSON.parse(r2.stdout);
    assert.ok(
      out2.contract_warnings.some(
        (w: { type: string; file: string; symbol: string; other_task: string }) =>
          w.type === 'reference-changed' &&
          w.file === 'src/contract.ts' &&
          w.symbol === 'price' &&
          w.other_task === t1.task_id,
      ),
      JSON.stringify(out2.contract_warnings),
    );

    // producer side: t1 learns t2's changed code uses the symbol it changed
    const r1 = await acorde(['check', '--json'], { cwd: t1.worktree_path });
    assert.equal(r1.code, 2);
    const out1 = JSON.parse(r1.stdout);
    assert.ok(
      out1.contract_warnings.some(
        (w: { type: string; file: string; symbol: string; other_task: string }) =>
          w.type === 'i-broke-others' &&
          w.file === 'src/contract.ts' &&
          w.symbol === 'price' &&
          w.other_task === t2.task_id,
      ),
      JSON.stringify(out1.contract_warnings),
    );
  } finally {
    await repo.cleanup();
  }
});

test('status surfaces reference-changed as a risk, including namespace imports', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const t1 = await startTask(repo.dir, 'cambiar contrato', ['--touches', 'src/contract.ts']);
    const t2 = await startTask(repo.dir, 'usar contrato', ['--touches', 'src/consumer.ts']);
    await writeAndCommit(t1.worktree_path, 'src/contract.ts', NEW_CONTRACT, 'feat: breakdown');
    await writeAndCommit(
      t2.worktree_path,
      'src/consumer.ts',
      "import * as contract from './contract.ts';\nexport const total = contract.price(100);\n",
      'feat: consumer',
    );

    const r = await acorde(['status', '--json'], { cwd: repo.dir });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const out = JSON.parse(r.stdout);
    const mine = out.tasks.find((t: { id: string }) => t.id === t2.task_id);
    assert.ok(
      mine.risks.some(
        (x: { type: string; file: string; symbol: string; other_task: string }) =>
          x.type === 'reference-changed' &&
          x.file === 'src/contract.ts' &&
          x.symbol === 'price' &&
          x.other_task === t1.task_id,
      ),
      JSON.stringify(mine.risks),
    );
  } finally {
    await repo.cleanup();
  }
});

test('no reference warning when the changed code references nothing that changed', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const t1 = await startTask(repo.dir, 'cambiar contrato', ['--touches', 'src/contract.ts']);
    const t2 = await startTask(repo.dir, 'independiente', ['--touches', 'src/solo.ts']);
    await writeAndCommit(t1.worktree_path, 'src/contract.ts', NEW_CONTRACT, 'feat: breakdown');
    await writeAndCommit(t2.worktree_path, 'src/solo.ts', 'export const solo = 1;\n', 'feat: solo');

    const out2 = JSON.parse((await acorde(['check', '--json'], { cwd: t2.worktree_path })).stdout);
    assert.deepEqual(out2.contract_warnings, []);
  } finally {
    await repo.cleanup();
  }
});

test('two changed files importing the same changed symbol yield exactly one warning', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const t1 = await startTask(repo.dir, 'cambiar contrato', ['--touches', 'src/contract.ts']);
    const t2 = await startTask(repo.dir, 'usar contrato', ['--touches', 'src/**']);
    await writeAndCommit(t1.worktree_path, 'src/contract.ts', NEW_CONTRACT, 'feat: breakdown');
    await writeAndCommit(
      t2.worktree_path,
      'src/consumer-a.ts',
      "import { price } from './contract.ts';\nexport const a = price(1);\n",
      'feat: consumer a',
    );
    await writeAndCommit(
      t2.worktree_path,
      'src/consumer-b.ts',
      "import { price } from './contract.ts';\nexport const b = price(2);\n",
      'feat: consumer b',
    );

    const out2 = JSON.parse((await acorde(['check', '--json'], { cwd: t2.worktree_path })).stdout);
    const hits = out2.contract_warnings.filter(
      (w: { type: string; symbol: string }) => w.type === 'reference-changed' && w.symbol === 'price',
    );
    assert.equal(hits.length, 1, JSON.stringify(out2.contract_warnings));
  } finally {
    await repo.cleanup();
  }
});

test('a syntactically broken changed file never crashes check', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const t1 = await startTask(repo.dir, 'cambiar contrato', ['--touches', 'src/contract.ts']);
    const t2 = await startTask(repo.dir, 'roto', ['--touches', 'src/broken.ts']);
    await writeAndCommit(t1.worktree_path, 'src/contract.ts', NEW_CONTRACT, 'feat: breakdown');
    await writeAndCommit(t2.worktree_path, 'src/broken.ts', 'import { ((( nope\n', 'feat: broken');

    const r2 = await acorde(['check', '--json'], { cwd: t2.worktree_path });
    assert.ok([0, 2].includes(r2.code), r2.stdout + r2.stderr);
    const out2 = JSON.parse(r2.stdout); // valid JSON envelope, no crash
    assert.ok(Array.isArray(out2.contract_warnings));
  } finally {
    await repo.cleanup();
  }
});

test('a declared assumption does not double-report as reference-changed', async () => {
  const repo = await makeRepo();
  try {
    await acorde(['init', '--test-command', 'true'], { cwd: repo.dir });
    const t1 = await startTask(repo.dir, 'cambiar contrato', ['--touches', 'src/contract.ts']);
    const t2 = await startTask(repo.dir, 'usar contrato', [
      '--touches',
      'src/consumer.ts',
      '--assumes',
      'src/contract.ts#price',
    ]);
    await writeAndCommit(t1.worktree_path, 'src/contract.ts', NEW_CONTRACT, 'feat: breakdown');
    await writeAndCommit(
      t2.worktree_path,
      'src/consumer.ts',
      "import { price } from './contract.ts';\nexport const total = price(100);\n",
      'feat: consumer',
    );

    const out2 = JSON.parse((await acorde(['check', '--json'], { cwd: t2.worktree_path })).stdout);
    assert.ok(
      out2.contract_warnings.some(
        (w: { type: string; symbol: string }) => w.type === 'assumed-changed' && w.symbol === 'price',
      ),
      JSON.stringify(out2.contract_warnings),
    );
    assert.ok(
      !out2.contract_warnings.some(
        (w: { type: string; symbol: string }) =>
          w.type === 'reference-changed' && w.symbol === 'price',
      ),
      JSON.stringify(out2.contract_warnings),
    );
  } finally {
    await repo.cleanup();
  }
});
