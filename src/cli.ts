import { UsageError } from './errors.ts';
import { runInit } from './commands/init.ts';
import { runStart } from './commands/start.ts';
import { runLand } from './commands/land.ts';
import { runCheck } from './commands/check.ts';
import { requireInit, type Result } from './commands/types.ts';

type Command = (argv: string[], cwd: string) => Promise<Result>;

const notImplemented: Command = async (_argv, cwd) => {
  const ctx = await requireInit(cwd);
  ctx.db.close();
  throw new UsageError('not implemented yet');
};

const commands: Record<string, Command> = {
  init: runInit,
  start: runStart,
  status: notImplemented,
  check: runCheck,
  land: runLand,
};

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  const json = rest.includes('--json');
  const argv = rest.filter((a) => a !== '--json');
  let result: Result;
  try {
    const fn = cmd ? commands[cmd] : undefined;
    if (!fn) {
      throw new UsageError(`unknown command: ${cmd ?? '(none)'} — usage: acorde <init|start|status|check|land>`);
    }
    result = await fn(argv, process.cwd());
  } catch (err) {
    const code = err instanceof UsageError ? err.code : 1;
    const message = err instanceof Error ? err.message : String(err);
    result = { code, data: { error: message }, human: `error: ${message}` };
  }
  if (json) {
    console.log(JSON.stringify({ ok: result.code === 0, code: result.code, ...result.data }));
  } else if (result.code === 0) {
    console.log(result.human);
  } else {
    console.error(result.human);
  }
  process.exitCode = result.code;
}

await main();
