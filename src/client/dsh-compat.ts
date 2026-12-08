/**
 * Pure helpers mirroring upstream DSH code (both packages are INLINE_SAFE but
 * not installed at build time, so their tiny logic is reproduced here):
 *  - `packages/util/workspace-path/src/file-address.ts` (sessionFileAddress / parseFileAddress)
 *  - `packages/api/session-controller/src/client/sessions/directories.ts` (sessionDirectory)
 */
import type { SessionId, SessionListState, Sessions } from "./dsh-types.js";

const FILE_ADDRESS_PREFIX = "dsh-resource://file/";

/** Component-encode one id or path segment, keeping `:` literal for drive letters. */
function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/%3A/gi, ":");
}
function encodePath(path: string): string {
  return path.split("/").map(encodeSegment).join("/");
}

/** `dsh-resource://file/session/<sessionId>/<path>` */
export function sessionFileAddress(sessionId: string, path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  return `${FILE_ADDRESS_PREFIX}session/${encodeSegment(sessionId)}/${encodePath(normalized)}`;
}

/** `dsh-resource://file/absolute/<path>` (leading `/` dropped). */
export function absoluteFileAddress(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const unc = normalized.startsWith("//");
  return `${FILE_ADDRESS_PREFIX}absolute/${unc ? "/" : ""}${encodePath(normalized.replace(/^\/+/, ""))}`;
}

export interface FileAddress {
  scope: "session" | "absolute";
  sessionId?: string;
  path: string;
}

/** Parse a `dsh-resource://file/…` address back into parts (query/fragment ignored). */
export function parseFileAddress(address: string): FileAddress | undefined {
  try {
    if (!address.startsWith(FILE_ADDRESS_PREFIX)) return undefined;
    const end = address.search(/[?#]/);
    const [scope, ...rest] = address.slice(FILE_ADDRESS_PREFIX.length, end === -1 ? undefined : end).split("/");
    if (scope === "session") {
      const [id, ...segments] = rest;
      if (id === undefined || id === "" || segments.length === 0) return undefined;
      return { scope, sessionId: decodeURIComponent(id), path: segments.map(decodeURIComponent).join("/") };
    }
    if (scope === "absolute") {
      if (rest.length === 0) return undefined;
      return { scope, path: `/${rest.map(decodeURIComponent).join("/")}` };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function projectedString(values: object | undefined, key: string): string | undefined {
  if (values === undefined) return undefined;
  const value: unknown = Reflect.get(values, key);
  return typeof value === "string" ? value : undefined;
}

/** Directory of one session from a list snapshot (for `useSessions` selectors). */
export function selectSessionDirectory(state: SessionListState, sessionId: SessionId): string | undefined {
  return (
    projectedString(state.projectionsBySession[sessionId]?.values, "workingDirectory") ??
    projectedString(state.byId[sessionId]?.projectionValues, "workingDirectory") ??
    state.byId[sessionId]?.cwd
  );
}

/** Directory of one session at gesture time: live projection first, then the list snapshot. */
export function sessionDirectory(sessions: Sessions, sessionId: SessionId): string | undefined {
  const live: unknown = sessions.binding(sessionId)?.session?.projections?.faceOf("workingDirectory").getSnapshot();
  return (typeof live === "string" ? live : undefined) ?? selectSessionDirectory(sessions.list.getSnapshot(), sessionId);
}
