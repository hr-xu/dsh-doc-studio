/**
 * Shared types for LaTeX project discovery, isolated compilation, diagnostics and SyncTeX.
 */

export type TexEngineChoice = "auto" | "pdflatex" | "xelatex" | "lualatex" | "tectonic";
export type TexDetectedEngine = "pdflatex" | "xelatex" | "lualatex";
export type TexToolchainKind = "latexmk" | "tectonic" | "existing-pdf" | "none";
export type TexResolvedEngine = TexDetectedEngine | "tectonic" | "existing-pdf" | "none";

export interface TexToolchainInfo {
  latexmk: string | null;
  pdflatex: string | null;
  xelatex: string | null;
  lualatex: string | null;
  tectonic: string | null;
  synctex: string | null;
  searchPath: string;
}

export interface TexDiagnostic {
  severity: "error" | "warning";
  /** Workspace-relative POSIX path when resolved. */
  file?: string;
  /** 1-based line number when available. */
  line?: number;
  message: string;
  raw?: string;
}

export interface TexProjectInfo {
  workdir: string;
  currentFile: string;
  rootFile: string;
  candidateRoots: string[];
  /** All `.tex` files reachable from `rootFile` via `\input` / `\include` / `\subfile` (root first). */
  projectFiles: string[];
  detectedEngine: TexDetectedEngine;
  availableToolchains: Array<"latexmk" | "tectonic" | "existing-pdf">;
  recommendedToolchain: TexToolchainKind;
  hasCachedPdf: boolean;
  hasExistingPdf: boolean;
  pdfVersion: string | null;
  synctexReady: boolean;
}

export interface TexCompileOptions {
  workdir: string;
  /** Any `.tex` file in the project (or the root file itself). */
  file: string;
  /** Optional explicit root `.tex` file (workspace-relative). */
  rootFile?: string;
  engine?: TexEngineChoice;
  /** Optional client-generated build ID so cancellation targets only the intended build. */
  buildId?: string;
  /** Override cache root directory (primarily for tests). */
  cacheBaseDir?: string;
  /** Override compile timeout in ms (default 90_000). */
  timeoutMs?: number;
}

export interface TexCompileResult {
  ok: boolean;
  cancelled?: boolean;
  buildId?: string;
  rootFile: string;
  engine: TexResolvedEngine;
  toolchain: TexToolchainKind;
  /** Absolute path to the latest usable PDF (preserved from last good build on failure). */
  pdfPath: string | null;
  /** Absolute path to the matching `.synctex.gz` (or `.synctex`) file when available. */
  synctexPath: string | null;
  /** Stable ETag-like version token for the usable PDF (`null` if no PDF exists). */
  pdfVersion: string | null;
  durationMs: number;
  errors: TexDiagnostic[];
  warnings: TexDiagnostic[];
  logTail: string;
  synctexReady: boolean;
}

/** Scale-independent normalized `[0..1]` rectangle on a PDF page (origin top-left). */
export interface PdfRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PdfAnchorHint {
  /** 1-based page number at creation time. */
  page: number;
  rects: PdfRect[];
  kind: "text" | "region";
}
