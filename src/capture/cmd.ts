import type { ContractCapture } from './types.ts';

// Escape hatch: a user-supplied command that signs symbols of languages the
// builtin capturers do not handle. Stub in the seam extraction; implemented
// by the capture-cmd unit (see odd/tasks/agent-native-v04.md S2).
export function cmdCapture(_command: string): ContractCapture {
  return {
    handles: () => false,
    captureSignature: async () => null,
  };
}
