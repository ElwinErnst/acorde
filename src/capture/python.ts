import type { ContractCapture } from './types.ts';

// Tree-sitter based Python capturer. Stub in the seam extraction; implemented
// by the python unit (see odd/tasks/agent-native-v04.md S3). Must stay
// optional: when the tree-sitter dependency is absent, handles() is false and
// the resolver falls through to "unsupported" exactly as before v0.4.
export const pythonCapture: ContractCapture = {
  handles: () => false,
  captureSignature: async () => null,
};
