import ts from 'typescript';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { git, GitError } from '../git.ts';
import type { CaptureOpts, ChangedOpts, ContractCapture } from './types.ts';

const TS_FILE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

export const typescriptCapture: Required<ContractCapture> = {
  handles: (file) => TS_FILE.test(file),

  async captureSignature(opts: CaptureOpts): Promise<string | null> {
    const sigs = await exportSignatures(opts.repoDir, opts.commit, opts.file);
    return sigs?.get(opts.symbol) ?? null;
  },

  async changedExportedSymbols(opts: ChangedOpts): Promise<string[]> {
    const a = (await exportSignatures(opts.repoDir, opts.commitA, opts.file)) ?? new Map();
    const b = (await exportSignatures(opts.repoDir, opts.commitB, opts.file)) ?? new Map();
    const changed = new Set<string>();
    for (const [name, sig] of a) {
      if (b.get(name) !== sig) changed.add(name);
    }
    for (const name of b.keys()) {
      if (!a.has(name)) changed.add(name);
    }
    return [...changed];
  },
};

// Signatures of every exported symbol of <file> as it was at <commit>.
// The Program is rooted at that single file: contracts inferred across files
// may not be captured precisely (documented v1 limit).
async function exportSignatures(
  repoDir: string,
  commit: string,
  file: string,
): Promise<Map<string, string> | null> {
  let content: string;
  try {
    content = (await git(['show', `${commit}:${file}`], { cwd: repoDir })).stdout;
  } catch (err) {
    if (err instanceof GitError) return null; // file absent at that commit
    throw err;
  }
  const scratch = await mkdtemp(join(tmpdir(), 'acorde-sym-'));
  try {
    const abs = join(scratch, file);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content);
    const program = ts.createProgram([abs], {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      allowJs: true,
      allowImportingTsExtensions: true,
      noEmit: true,
    });
    const source = program.getSourceFile(abs);
    if (!source) return null;
    const checker = program.getTypeChecker();
    const moduleSym = checker.getSymbolAtLocation(source);
    if (!moduleSym) return new Map(); // not a module: no exports
    const out = new Map<string, string>();
    for (const sym of checker.getExportsOfModule(moduleSym)) {
      out.set(sym.getName(), describeSymbol(checker, sym));
    }
    return out;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function describeSymbol(checker: ts.TypeChecker, sym: ts.Symbol): string {
  const target = sym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym;
  const parts: string[] = [];
  if (target.flags & (ts.SymbolFlags.Function | ts.SymbolFlags.Variable | ts.SymbolFlags.Class)) {
    parts.push(`value: ${expandType(checker, checker.getTypeOfSymbol(target))}`);
  }
  if (target.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Class)) {
    parts.push(`type: ${expandType(checker, checker.getDeclaredTypeOfSymbol(target))}`);
  }
  if (target.flags & ts.SymbolFlags.Enum) {
    parts.push(`enum: ${describeEnum(checker, target)}`);
  }
  return parts.join(' | ');
}

// Enums compare by their members in declaration order: name AND value both
// matter (an implicit value shifts when members move), and const-ness is part
// of the contract because const enum members are inlined at use sites.
function describeEnum(checker: ts.TypeChecker, sym: ts.Symbol): string {
  const members: string[] = [];
  let isConst = false;
  for (const decl of sym.declarations ?? []) {
    if (!ts.isEnumDeclaration(decl)) continue;
    if (decl.modifiers?.some((m) => m.kind === ts.SyntaxKind.ConstKeyword)) isConst = true;
    for (const member of decl.members) {
      // getConstantValue resolves implicit and constant-expression values;
      // a computed member falls back to its initializer text
      const value = checker.getConstantValue(member);
      const printed =
        typeof value === 'string'
          ? JSON.stringify(value)
          : value !== undefined
            ? String(value)
            : (member.initializer?.getText() ?? '?');
      members.push(`${member.name.getText()} = ${printed}`);
    }
  }
  return `${isConst ? 'const ' : ''}{ ${members.join('; ')} }`;
}

const FMT = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.InTypeAlias;

// One-level structural expansion so interfaces/classes compare by members,
// not by their (stable) name. Overloads: best effort, every call signature listed.
function expandType(checker: ts.TypeChecker, type: ts.Type): string {
  if (!(type.flags & ts.TypeFlags.Object)) {
    // primitives, literals and unions: their printed form IS the contract
    // (expanding would list apparent members like Number.prototype's)
    return checker.typeToString(type, undefined, FMT);
  }
  const calls = type.getCallSignatures().map((s) => checker.signatureToString(s, undefined, FMT));
  const props = type
    .getProperties()
    .map((p) => `${p.getName()}: ${checker.typeToString(checker.getTypeOfSymbol(p), undefined, FMT)}`)
    .sort();
  if (calls.length === 0 && props.length === 0) {
    return checker.typeToString(type, undefined, FMT);
  }
  return [...calls, ...props].join('; ');
}
