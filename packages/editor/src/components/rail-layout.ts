/**
 * Layout for the comment rail in "anchored" mode: every card sits next to the text it quotes and
 * travels with the document scroll.
 *
 *   top[i] = clamp(anchorY[i] - scrollTop, minTop, …)        (anchor inside the viewport)
 *
 *  - `anchorY` is measured from the top of the scroll *content*; the caller subtracts the body's
 *    current `scrollTop`, so scrolling the document moves the cards with it.
 *  - A card whose anchor has scrolled fully above the viewport is hidden (it "leaves" with its
 *    sentence); a card whose anchor is still below the viewport is hidden until reached.
 *  - Anchors under the floating header stay visible just below it until their anchor leaves.
 *  - Move neighbors away from the active anchor while keeping every card below the header.
 */
export interface RailItem {
  id: string;
  /** Anchor top relative to the scroll content, or null when the anchor is out of the viewport. */
  y: number | null;
  /** For a null `y`: whether the anchor lies above the viewport. */
  above: boolean;
}

export interface RailLayoutInput {
  items: RailItem[];
  heights: ReadonlyMap<string, number>;
  activeId: string | null;
  /** Pixels the document is currently scrolled (subtracted from every anchor). */
  scrollTop?: number;
  /** Height reserved at the top for the floating header. */
  minTop?: number;
  /** Height of the rail viewport; anchors beyond it are not shown yet. */
  viewportHeight?: number;
  gap?: number;
  /** Anchor heights farther than this from the top are still rendered but not pulled up. */
  reach?: number;
}

export interface RailLayout {
  tops: Map<string, number>;
  /** Threads whose anchor is in view and therefore rendered. */
  visible: Set<string>;
  /** Total content height the rail needs. */
  height: number;
}

const DEFAULT_EXPANDED_HEIGHT = 72;
const DEFAULT_SUMMARY_HEIGHT = 32;

export function layoutRail(input: RailLayoutInput): RailLayout {
  const gap = input.gap ?? 6;
  const scroll = input.scrollTop ?? 0;
  const minTop = input.minTop ?? 0;
  const vh = input.viewportHeight ?? 0;
  const tops = new Map<string, number>();
  const visible = new Set<string>();
  if (input.items.length === 0) return { tops, visible, height: 0 };

  const h = (id: string) => input.heights.get(id) ?? (id === input.activeId ? DEFAULT_EXPANDED_HEIGHT : DEFAULT_SUMMARY_HEIGHT);
  const positioned = input.items
    .map((item) => {
      if (item.y === null) return { item, y: item.above ? -1e6 : 1e6 };
      // Anchor position in viewport coordinates, then clamped below the header.
      const raw = item.y - scroll;
      const y = Math.max(minTop, raw);
      return { item, y, raw };
    })
    .sort((a, b) => (a.raw ?? a.y) - (b.raw ?? b.y));

  for (const { item, raw } of positioned) {
    if (raw === undefined) continue;
    const height = h(item.id);
    // Leave the viewport together with the quoted text; wait below until the text is reached.
    if (raw + height <= 0) continue;
    if (vh > 0 && raw > vh + (input.reach ?? 0)) continue;
    visible.add(item.id);
  }

  const shown = positioned.filter((p) => visible.has(p.item.id));
  if (shown.length === 0) return { tops, visible, height: 0 };
  const values: number[] = shown.map((p) => p.y);
  for (let i = 1; i < shown.length; i++) {
    values[i] = Math.max(values[i]!, values[i - 1]! + h(shown[i - 1]!.item.id) + gap);
  }
  const activeIndex = input.activeId ? shown.findIndex((p) => p.item.id === input.activeId) : -1;
  if (activeIndex > 0) {
    const floors = [minTop];
    for (let i = 1; i <= activeIndex; i++) {
      floors[i] = floors[i - 1]! + h(shown[i - 1]!.item.id) + gap;
    }
    values[activeIndex] = Math.max(shown[activeIndex]!.y, floors[activeIndex]!);
    for (let i = activeIndex + 1; i < shown.length; i++) {
      values[i] = Math.max(values[i]!, values[i - 1]! + h(shown[i - 1]!.item.id) + gap);
    }
    for (let i = activeIndex - 1; i >= 0; i--) {
      values[i] = Math.max(floors[i]!, Math.min(values[i]!, values[i + 1]! - gap - h(shown[i]!.item.id)));
    }
  }
  shown.forEach((p, i) => tops.set(p.item.id, values[i]!));
  const last = values[values.length - 1]!;
  return { tops, visible, height: Math.max(0, last + h(shown[shown.length - 1]!.item.id)) };
}
