import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRepo, acorde, writeAndCommit } from './helpers/fixtures.ts';
import { findCommonDir } from '../src/repo.ts';
import { openDb } from '../src/db.ts';

function expectJson(
  r: { code: number; stdout: string; stderr: string },
  code: number,
  label: string,
): Record<string, unknown> {
  assert.equal(r.code, code, `${label}: exit code (stdout=${r.stdout} stderr=${r.stderr})`);
  const out = JSON.parse(r.stdout) as { ok: boolean; code: number };
  assert.equal(out.code, code, `${label}: json code`);
  assert.equal(out.ok, code === 0, `${label}: json ok`);
  return out as unknown as Record<string, unknown>;
}

test('every command speaks the same json contract across success and failure', async () => {
  const repo = await makeRepo();
  try {
    const cwd = repo.dir;
    // 1: not initialized
    expectJson(await acorde(['status', '--json'], { cwd }), 1, 'status sin init');
    // 0: init ok · 1: init missing flag
    expectJson(await acorde(['init', '--test-command', 'true', '--json'], { cwd }), 0, 'init');
    expectJson(await acorde(['init', '--json'], { cwd }), 1, 'init sin test-command');
    // 1: start missing intent · 0: start ok
    expectJson(await acorde(['start', '--json'], { cwd }), 1, 'start sin intent');
    const t1 = expectJson(
      await acorde(['start', 'cambiar contrato', '--touches', 'docs/**', '--json'], { cwd }),
      0,
      'start t1',
    ) as { task_id: string; worktree_path: string };
    const t2 = expectJson(
      await acorde(
        ['start', 'usar contrato', '--assumes', 'src/contract.ts#price', '--json'],
        { cwd },
      ),
      0,
      'start t2',
    ) as { worktree_path: string };
    // 0: status
    expectJson(await acorde(['status', '--json'], { cwd }), 0, 'status');
    // 2: check findings (t1 declared docs/** but changes src/contract.ts)
    await writeAndCommit(
      t1.worktree_path,
      'src/contract.ts',
      'export function price(n: number): { net: number; tax: number } {\n  return { net: n, tax: n * 0.21 };\n}\n',
      'feat: breakdown',
    );
    expectJson(await acorde(['check', '--json'], { cwd: t1.worktree_path }), 2, 'check hallazgos');
    // 0: land ok
    expectJson(await acorde(['land', '--json'], { cwd: t1.worktree_path }), 0, 'land t1');
    // 3: land broken contract
    await writeAndCommit(
      t2.worktree_path,
      'src/consumer.ts',
      'export const c = 1;\n',
      'feat: consumer',
    );
    expectJson(await acorde(['land', '--json'], { cwd: t2.worktree_path }), 3, 'land contrato roto');
    // 4: land failing tests
    await acorde(['init', '--test-command', 'exit 1', '--json'], { cwd });
    const t3 = expectJson(
      await acorde(['start', 'tests rotos', '--json'], { cwd }),
      0,
      'start t3',
    ) as { worktree_path: string };
    await writeAndCommit(t3.worktree_path, 'src/t3.ts', 'export const t3 = 1;\n', 'feat: t3');
    expectJson(await acorde(['land', '--json'], { cwd: t3.worktree_path }), 4, 'land tests fallan');
    // 6: land --no-wait with the lock held
    const db = openDb(await findCommonDir(cwd));
    db.prepare(
      'UPDATE land_lock SET holder_pid = ?, holder_task = ?, acquired_at = ?, heartbeat = ? WHERE id = 1',
    ).run(process.pid, 'holder', Date.now(), Date.now());
    db.close();
    expectJson(
      await acorde(['land', '--no-wait', '--json'], { cwd: t3.worktree_path }),
      6,
      'land ocupado',
    );
  } finally {
    await repo.cleanup();
  }
});
