// Plumbing shared by the page's cards: element lookup, button groups, the status line, and what a card needs to
// know about the page (the App interface, which main.ts implements).
import type { Display, Scenario } from './catalog';
import type { Pane } from './pane';
import type { Side } from './state';

/** What a card needs from the page. */
export interface App {
  /** The maps on screen: the left one, and the right one in the split view. */
  panes(): [Side, Pane][];
  /** The scenario shown on one side. */
  scenario(side: Side): Scenario;
  /** What the map on one side shows: the scenario's maxima, or a frame of its animation. */
  display(side: Side): Display;
  /** Show one frame of the animation on the maps, starting the animation view if needed (it stays paused). */
  goToFrame(frame: number): void;
  /** Write the state to the URL; `push` adds a history entry, so Back returns to the previous state. */
  commit(push?: boolean): void;
}

export const $ = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;

export const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);

/** The message over the map: the scenario shown, or an error. An empty text hides it. */
export function setStatus(text: string, error = false) {
  const el = $('#status');
  el.textContent = text;
  el.classList.toggle('error', error);
  el.hidden = !text;
}

/**
 * Fill `container` with one button per item and return a function that marks the buttons that are on. Used for
 * one-of-many choices (2D or 3D) and for independent toggles (the layers); `title` explains a button's state.
 */
export function buttonGroup(container: HTMLElement, items: [string, string][], isOn: (id: string) => boolean,
                            click: (id: string) => void, title?: (id: string, on: boolean) => string): () => void {
  const buttons = items.map(([id, text]) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = text;
    b.addEventListener('click', () => click(id));
    return { id, b };
  });
  container.replaceChildren(...buttons.map(({ b }) => b));
  const render = () => buttons.forEach(({ id, b }) => {
    const on = isOn(id);
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
    if (title) b.title = title(id, on);
  });
  render();
  return render;
}
