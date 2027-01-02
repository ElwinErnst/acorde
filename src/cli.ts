import { UsageError } from './errors.ts';
import { runInit } from './commands/init.ts';
import { runStart } from './commands/start.ts';
import { runLand } from './commands/land.ts';
import { runCheck } from './commands/check.ts';
import { runStatus } from './commands/status.ts';
import { runSync } from './commands/sync.ts';
import { type Result } from './commands/types.ts';

type Command = (argv: string[], cwd: string) => Promise<Result>;

const commands: Record<string, Command> = {
  init: runInit,
  start: runStart,
  status: runStatus,
  check: runCheck,
  land: runLand,
  sync: runSync,
};

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  // everything after a literal "--" is positional-only: never read as the
  // --json flag here, passed through verbatim to the subcommand's parser
  const sep = rest.indexOf('--');
  const head = sep === -1 ? rest : rest.slice(0, sep);
  const tail = sep === -1 ? [] : rest.slice(sep);
  const json = head.includes('--json');
  const argv = [...head.filter((a) => a !== '--json'), ...tail];
  let result: Result;
  try {
    const fn = cmd ? commands[cmd] : undefined;
    if (!fn) {
      throw new UsageError(`unknown command: ${cmd ?? '(none)'} — usage: acorde <init|start|status|check|land|sync>`);
    }
    result = await fn(argv, process.cwd());
  } catch (err) {
    const code = err instanceof UsageError ? err.code : 1;
    const message = err instanceof Error ? err.message : String(err);
    const debug =
      process.env.ACORDE_DEBUG && err instanceof Error ? { stack: err.stack } : undefined;
    result = { code, data: { error: message, ...debug }, human: `error: ${message}` };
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
