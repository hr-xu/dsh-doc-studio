/** The plugin's root client context, captured in `apply` for slot components (slots receive props, not ctx). */
import type { ClientContext } from "./dsh-types.js";

let root: ClientContext | null = null;

export function setRootContext(ctx: ClientContext): void {
  root = ctx;
}

export function getRootContext(): ClientContext {
  if (!root) throw new Error("dsh-doc-studio: client root context not initialised (apply not called)");
  return root;
}
