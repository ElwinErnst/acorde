import ts from 'typescript';
import { posix } from 'node:path';
import { git, GitError } from './git.ts';

const TS_FILE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

export interface SymbolRef {
  file: string;
  symbol: string; // exported name; '*' means "any export of that module"
}

export interface ReferencesOpts {
  repoDir: string;
  ref: string;
  file: string;
}

// External symbols a TS/JS file references through its import/re-export
// declarations, as it was at <ref>. AST scan only (no type-checker): cheap
// enough to run across every active task. Only relative specifiers are
// resolved; packages and tsconfig path aliases are out of scope (v1 limit).
export async function referencedSymbols(opts: ReferencesOpts): Promise<SymbolRef[]> {
  const content = await fileAt(opts.repoDir, opts.ref, opts.file);
  if (content === null) return [];
  const tree = await treeFiles(opts.repoDir, opts.ref);
  const source = ts.createSourceFile(opts.file, content, ts.ScriptTarget.ESNext, false);
  const out: SymbolRef[] = [];
  const seen = new Set<string>();
  const add = (file: string, symbol: string): void => {
    const key = `${file}#${symbol}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ file, symbol });
    }
  };

  for (const stmt of source.statements) {
    if (ts.isImportDeclaration(stmt)) {
      const file = resolveSpecifier(stmt.moduleSpecifier, opts.file, tree);
      if (!file || !stmt.importClause) continue;
      if (stmt.importClause.name) add(file, 'default');
      const bindings = stmt.importClause.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) add(file, '*');
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) add(file, (el.propertyName ?? el.name).text);
      }
    } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier) {
      const file = resolveSpecifier(stmt.moduleSpecifier, opts.file, tree);
      if (!file) continue;
      if (!stmt.exportClause) {
        add(file, '*'); // export * from '...'
      } else if (ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) add(file, (el.propertyName ?? el.name).text);
      } else {
        add(file, '*'); // export * as ns from '...'
      }
    }
  }
  return out;
}

async function fileAt(repoDir: string, ref: string, file: string): Promise<string | null> {
  try {
    return (await git(['show', `${ref}:${file}`], { cwd: repoDir })).stdout;
  } catch (err) {
    if (err instanceof GitError) return null; // file absent at that ref
    throw err;
  }
}

async function treeFiles(repoDir: string, ref: string): Promise<Set<string>> {
  const { stdout } = await git(['ls-tree', '-r', '--name-only', ref], { cwd: repoDir });
  return new Set(stdout.split('\n').filter(Boolean));
}

function resolveSpecifier(
  specifier: ts.Expression,
  importingFile: string,
  tree: Set<string>,
): string | null {
  if (!ts.isStringLiteral(specifier)) return null;
  const spec = specifier.text;
  if (!spec.startsWith('./') && !spec.startsWith('../')) return null;
  const base = posix.normalize(posix.join(posix.dirname(importingFile), spec));
  if (base.startsWith('..')) return null; // escapes the repository
  if (TS_FILE.test(base) && tree.has(base)) return base;
  for (const ext of EXTENSIONS) {
    if (tree.has(base + ext)) return base + ext;
  }
  for (const ext of EXTENSIONS) {
    const index = `${base}/index${ext}`;
    if (tree.has(index)) return index;
  }
  return null;
}
