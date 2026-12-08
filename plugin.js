// dsh-doc-studio — DSH Host plugin entry (ESM; the package is `"type": "module"`).
//
// Contract (docs/STEP0-HOST-CONTRACT.md): the Cordis Loader imports this module for the row named in
// cordis.patch.yml, unwraps `default` and applies `{ name, inject, Config?, apply(ctx, config) }`.
// The top level stays static; the Host half is imported inside `apply` (lazy load).

/** Display name for fiber diagnostics; never the reserved `bot` / `local-*`. */
export const name = 'dsh-doc-studio'

/** Services the Host half reads on `ctx`; the fiber waits until all are up. */
export const inject = ['connection', 'tools', 'skills']

/**
 * @param ctx {import('@deepseek-ai/cordis').Context}
 * @param config {{ workdir?: string }}
 */
export async function apply(ctx, config) {
  const host = await import('./dist/host/index.js')
  await host.apply(ctx, config)
}
