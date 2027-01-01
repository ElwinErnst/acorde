import { createRequire } from 'node:module';
import { git, GitError } from '../git.ts';
import type { CaptureOpts, ContractCapture } from './types.ts';

// Tree-sitter based Python capturer (v0.4, S3). Best-effort TEXTUAL contracts:
// unlike the TypeScript capturer there is no type checker here — the signature
// is the normalized source text of the symbol's header, nothing is inferred.
//
// Distribution: the wasm stack (web-tree-sitter + the tree-sitter-python
// grammar wasm) is OPTIONAL. It ships as devDependencies (so npm test / CI
// exercise this capturer) and as optional peerDependencies for consumers who
// want python contracts. When it is not installed, handles() returns false
// and the resolver falls through to the pre-v0.4 "unsupported" paths — a repo
// without the dependency behaves exactly as before.
//
// Capture semantics (top-level symbols only):
//   def name(params) -> ret:   → 'def name(params) -> ret' (normalized header)
//   class Name(bases):         → class header + its direct def method headers,
//                                methods sorted, all joined with '; '
//   NAME = ...                 → the assignment statement's source, normalized
//   decorated defs/classes     → the def/class header only (decorators ignored)
//   symbol absent at top level → null; file absent at commit → null
//   grammar or parse failure   → null (never throw)
// '' (exists-but-unsignable) is never produced: anything this capturer cannot
// sign simply is not found, which start/land already treat as "not an export".

// Structural subset of the web-tree-sitter API we use, so this module carries
// no type-level dependency on the optional package either.
interface PyNode {
  type: string;
  text: string;
  startIndex: number;
  endIndex: number;
  children: Array<PyNode | null>;
  childForFieldName(name: string): PyNode | null;
}
interface PyParser {
  parse(source: string): { rootNode: PyNode; delete?: () => void } | null;
}

const require_ = createRequire(import.meta.url);
const GRAMMAR_WASM = 'tree-sitter-python/tree-sitter-python.wasm';

// handles() must be synchronous, so availability is a (cached) resolve probe:
// can both the runtime and the grammar wasm be found from here? Resolution
// starts at this file, so it finds acorde's own node_modules in development
// and walks up into the consumer's node_modules when acorde is installed.
let resolvable: boolean | undefined;
function depsResolve(): boolean {
  if (resolvable === undefined) {
    try {
      require_.resolve('web-tree-sitter');
      require_.resolve(GRAMMAR_WASM);
      resolvable = true;
    } catch {
      resolvable = false;
    }
  }
  return resolvable;
}

// The actual (async, expensive) load happens once, lazily, on first capture.
// Any failure — module shape, wasm init, grammar/ABI mismatch — degrades to
// null signatures instead of throwing, per the return contract.
let parserOnce: Promise<PyParser | null> | undefined;
function loadParser(): Promise<PyParser | null> {
  parserOnce ??= (async () => {
    try {
      const { Parser, Language } = await import('web-tree-sitter');
      await Parser.init();
      const language = await Language.load(require_.resolve(GRAMMAR_WASM));
      const parser = new Parser();
      parser.setLanguage(language);
      return parser as PyParser;
    } catch {
      return null;
    }
  })();
  return parserOnce;
}

// Whitespace normalization so formatting-only edits do not change a signature:
// collapse every internal whitespace run (spaces, newlines, indentation) to
// one space and strip the trailing colon. Best-effort limit: whitespace that
// appears or disappears AGAINST a token (e.g. reflowing '(n' into '(\n  n')
// still changes the text, and whitespace inside string defaults is collapsed
// like any other.
function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim().replace(/\s*:$/, '');
}

// Header = source from the node's start to its body's start (the 'def ... :'
// or 'class ... :' line(s), however they were wrapped), normalized.
function header(node: PyNode, source: string): string {
  const body = node.childForFieldName('body');
  return normalize(source.slice(node.startIndex, body ? body.startIndex : node.endIndex));
}

function name(node: PyNode): string | null {
  return node.childForFieldName('name')?.text ?? null;
}

// Unwrap '@decorator\ndef ...' to the inner def/class: per S3 the signature of
// a decorated def is the def header only.
function unwrap(node: PyNode): PyNode {
  if (node.type === 'decorated_definition') {
    return node.childForFieldName('definition') ?? node;
  }
  return node;
}

function classSignature(node: PyNode, source: string): string {
  const methods: string[] = [];
  for (const raw of node.childForFieldName('body')?.children ?? []) {
    if (!raw) continue;
    const child = unwrap(raw);
    if (child.type === 'function_definition') methods.push(header(child, source));
  }
  return [header(node, source), ...methods.sort()].join('; ');
}

function signatureOf(root: PyNode, source: string, symbol: string): string | null {
  for (const raw of root.children) {
    if (!raw) continue;
    const node = unwrap(raw);
    if (node.type === 'function_definition' && name(node) === symbol) {
      return header(node, source);
    }
    if (node.type === 'class_definition' && name(node) === symbol) {
      return classSignature(node, source);
    }
    // top-level simple assignment: NAME = ... (tuple/attribute targets are not
    // simple names and are skipped — best-effort, documented above)
    if (node.type === 'expression_statement') {
      const expr = node.children[0];
      if (
        expr?.type === 'assignment' &&
        expr.childForFieldName('left')?.type === 'identifier' &&
        expr.childForFieldName('left')?.text === symbol
      ) {
        return normalize(node.text);
      }
    }
  }
  return null;
}

export const pythonCapture: ContractCapture = {
  handles: (file) => /\.py$/.test(file) && depsResolve(),

  async captureSignature(opts: CaptureOpts): Promise<string | null> {
    let content: string;
    try {
      content = (await git(['show', `${opts.commit}:${opts.file}`], { cwd: opts.repoDir })).stdout;
    } catch (err) {
      if (err instanceof GitError) return null; // file absent at that commit
      throw err;
    }
    const parser = await loadParser();
    if (!parser) return null;
    try {
      const tree = parser.parse(content);
      if (!tree) return null;
      try {
        return signatureOf(tree.rootNode, content, opts.symbol);
      } finally {
        tree.delete?.(); // free wasm-side memory
      }
    } catch {
      return null; // parse failure → not capturable, never throw
    }
  },

  // no changedExportedSymbols: auto-detection stays TypeScript-only in v0.4 —
  // the warning scan skips capturers without it (documented limit).
};
