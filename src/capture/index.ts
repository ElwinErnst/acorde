import { typescriptCapture } from './typescript.ts';
import { cmdCapture } from './cmd.ts';
import { pythonCapture } from './python.ts';
import type { CaptureOpts, ChangedOpts, ContractCapture } from './types.ts';

export type { CaptureOpts, ChangedOpts, ContractCapture } from './types.ts';

// Resolution order: the builtin TypeScript capturer owns its extensions; a
// configured capture-cmd takes everything it claims next; the optional python
// plugin last. No capturer → null, and callers keep their existing
// "not an export / unsupported" error paths.
function resolve(file: string, captureCmd?: string): ContractCapture | null {
  if (typescriptCapture.handles(file)) return typescriptCapture;
  if (captureCmd) {
    const cmd = cmdCapture(captureCmd);
    if (cmd.handles(file)) return cmd;
  }
  if (pythonCapture.handles(file)) return pythonCapture;
  return null;
}

export async function captureSignature(
  opts: CaptureOpts & { captureCmd?: string },
): Promise<string | null> {
  const capturer = resolve(opts.file, opts.captureCmd);
  if (!capturer) return null;
  return capturer.captureSignature(opts);
}

// Auto-detection of changed exports (warnings): TypeScript-only in v0.4 —
// capturers without changedExportedSymbols are skipped by the warning scan.
export async function changedExportedSymbols(opts: ChangedOpts): Promise<string[]> {
  if (!typescriptCapture.handles(opts.file)) return [];
  return typescriptCapture.changedExportedSymbols(opts);
}
