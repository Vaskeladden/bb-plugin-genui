// Where a block's full-screen view goes: over the pane holding the block, not
// the whole window, when BB shows threads side by side or stacked, or when the
// thread's side panel is open beside it. bb draws its in-app browser in that
// side panel as a native view above every page element, so a view that filled
// the window slid under the browser and lost its top bar and close button.
// Read from BB's split markup (`data-split-pane-id`) and its resizable panels
// (`data-panel`, `data-panel-group-id`); if BB renames them, views cover the
// whole window again, as they do with one pane and no side panel.
import { type RefObject, useLayoutEffect, useState } from "react";

const PANE = "[data-split-pane-id]";

/** A rectangle in client coordinates (CSS px), as `position: fixed` places it. */
export interface Bounds {
  readonly top: number;
  readonly left: number;
  readonly width: number;
  readonly height: number;
}

/** True when a panel beside the pane's own one (the thread's side panel) is open. */
function besideOpenPanel(pane: Element): boolean {
  const panel = pane.closest<HTMLElement>("[data-panel][data-panel-group-id]");
  const group = panel?.dataset.panelGroupId;
  if (panel == null || group === undefined) return false;
  return [...document.querySelectorAll<HTMLElement>("[data-panel][data-panel-group-id]")].some(
    (other) => other.dataset.panelGroupId === group && other !== panel && !other.contains(pane) && other.getBoundingClientRect().width > 0,
  );
}

/**
 * The BB split pane holding `anchor` while `active`, kept current as the
 * pane is resized, the side panel opens or closes, or the window changes;
 * null with a single pane and no side panel open (the view fills the window).
 */
export function usePaneBounds(anchor: RefObject<Element | null>, active: boolean): Bounds | null {
  const [bounds, setBounds] = useState<Bounds | null>(null);
  useLayoutEffect(() => {
    const pane = active ? anchor.current?.closest(PANE) : null;
    if (pane == null) {
      setBounds(null);
      return;
    }
    const measure = () => {
      if (document.querySelectorAll(PANE).length < 2 && !besideOpenPanel(pane)) {
        setBounds(null);
        return;
      }
      const { top, left, width, height } = pane.getBoundingClientRect();
      setBounds((last) => (last?.top === top && last.left === left && last.width === width && last.height === height ? last : { top, left, width, height }));
    };
    measure();
    // A pane moves when the sidebar or a neighbour is resized, and then resizes
    // too; it also narrows or widens as the side panel opens or closes.
    const observer = new ResizeObserver(measure);
    observer.observe(pane);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [anchor, active]);
  return bounds;
}
