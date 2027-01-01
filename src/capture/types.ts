export interface CaptureOpts {
  repoDir: string;
  commit: string;
  file: string;
  symbol: string;
}

export interface ChangedOpts {
  repoDir: string;
  commitA: string;
  commitB: string;
  file: string;
}

// A contract capturer turns "this symbol in this file at this commit" into a
// comparable signature string. Return contract (shared by every capturer):
//   string  = the signature (the comparable contract)
//   ''      = the symbol exists but its kind cannot be signed
//   null    = the symbol is not exported there (or the file is absent)
export interface ContractCapture {
  /** can this capturer sign symbols of this file? (by extension) */
  handles(file: string): boolean;
  captureSignature(opts: CaptureOpts): Promise<string | null>;
  /**
   * Exported symbols whose signature differs between two commits. Optional:
   * capturers without it are skipped by the auto-detection warning scan
   * (v0.4 limit: auto-detection is TypeScript-only).
   */
  changedExportedSymbols?(opts: ChangedOpts): Promise<string[]>;
}
