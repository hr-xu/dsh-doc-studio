/**
 * Local type shim: `approx-string-match@2.x` ships no `.d.ts`.
 * Shape copied from the package README / `build/src/index.js` (verified in Step 0).
 */
declare module "approx-string-match" {
  export interface Match {
    /** Inclusive start offset of the match in `text`. */
    start: number;
    /** Exclusive end offset of the match in `text`. */
    end: number;
    /** Edit distance of the matched segment from `pattern`. */
    errors: number;
  }

  /**
   * Find the closest matches of `pattern` in `text` allowing up to `maxErrors`
   * (insertions, substitutions or deletions). Returns every match that has the
   * lowest number of errors, or an empty array when nothing matches within
   * `maxErrors`.
   */
  export default function search(text: string, pattern: string, maxErrors: number): Match[];
}
