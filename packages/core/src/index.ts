/**
 * @dsh-doc-studio/core
 *
 * Pure Node/TS core with zero host (DSH / browser) dependencies.
 * Shared by the DSH Host plugin (`src/host`) and the standalone stdio MCP entry (`bin/`).
 */

export const CORE_VERSION = "0.1.0";

/** DSH plugin name (never use reserved names such as `bot`, `local-*`, `local-acp-*`). */
export const PLUGIN_NAME = "dsh-doc-studio";

/** Same-origin HTTP prefix used by the Host routes and the Web client. */
export const API_PREFIX = "/api/doc-studio";

/** Directory (relative to workspace root) for the default sidecar comment store. */
export const SIDECAR_DIR = ".ds-comments";

/** Supported document extensions. */
export const SUPPORTED_EXTENSIONS = [".md", ".markdown", ".tex"] as const;

export * from "./comments/schema.js";
export * from "./comments/anchor.js";
export * from "./comments/adapters/sidecar.js";
export * from "./comments/adapters/inline.js";
export * from "./comments/service.js";
export * from "./tools.js";
export * from "./mcp.js";
export * from "./sync/index.js";
export * from "./inline-edit/index.js";
export * from "./tex/index.js";
export * from "./history/index.js";
export * from "./watchlist/index.js";
export { PathError, resolveDocPath, resolveWorkdir, toPosix, isInside, shortId } from "./paths.js";
