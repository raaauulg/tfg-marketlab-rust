// Keyboard shortcuts of the terminal: space (pause / resume), `.` (step), `+` / `−` (speed), `?` (help of the
// active panel), `g` (glossary), Alt 1–3 (layout of the market screen), ← / → (the fixed instant back and forth
// by a quantum, by a second with Shift) and Esc (let the instant go). They stay quiet while the focus is in a
// text field, take no other key pressed with Ctrl, Alt or Meta, and leave Tab alone, so keyboard navigation
// keeps working; the arrows are left to the controls that move with them (a slider, a menu, a set of tabs).

export type ShortcutAction =
  | "toggle-pause"
  | "step"
  | "faster"
  | "slower"
  | "help"
  | "glossary"
  | "layout-1"
  | "layout-2"
  | "layout-3"
  | "instant-back"
  | "instant-forward"
  | "instant-back-long"
  | "instant-forward-long"
  | "instant-release";

/** The part of a keyboard event and of its target the shortcuts look at. */
export interface KeyLike {
  key: string;
  /** Physical key (`Digit1`): with Alt held, some keyboards turn the digits into other characters. */
  code?: string;
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  repeat?: boolean;
  target?: unknown;
}

interface ElementLike {
  tagName?: string;
  isContentEditable?: boolean;
  getAttribute?(name: string): string | null;
  type?: string;
}

const TEXT_INPUT_TYPES = new Set(["text", "search", "url", "email", "password", "number", "tel", "date", "time", "datetime-local", "month", "week", ""]);
/** Roles of controls that act on Space themselves. */
const SPACE_ROLES = new Set(["button", "checkbox", "radio", "switch", "tab", "option", "menuitem", "menuitemradio", "menuitemcheckbox", "slider", "spinbutton", "combobox"]);

/** True when typing in the element must not be taken as a shortcut. */
export function isTextField(target: unknown): boolean {
  const element = target as ElementLike | null;
  if (!element || typeof element !== "object") return false;
  if (element.isContentEditable) return true;
  const tag = (element.tagName ?? "").toUpperCase();
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") return TEXT_INPUT_TYPES.has((element.type ?? element.getAttribute?.("type") ?? "").toLowerCase());
  const role = element.getAttribute?.("role");
  return role === "textbox" || role === "searchbox";
}

/** Roles of controls that move with the arrow keys. */
const ARROW_ROLES = new Set(["slider", "spinbutton", "tab", "tablist", "radio", "radiogroup", "menu", "menuitem", "menuitemradio", "menuitemcheckbox", "listbox", "option", "combobox", "tree", "treeitem", "grid", "gridcell"]);

/** True when the element does something with the arrow keys itself (an input of any kind, a menu, tabs…). */
function takesArrows(target: unknown): boolean {
  const element = target as ElementLike | null;
  if (!element || typeof element !== "object") return false;
  const tag = (element.tagName ?? "").toUpperCase();
  if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return true;
  const role = element.getAttribute?.("role");
  return role !== null && role !== undefined && ARROW_ROLES.has(role);
}

/** True when the element does something with Space itself (a button, a toggle, a tab…). */
function takesSpace(target: unknown): boolean {
  const element = target as ElementLike | null;
  if (!element || typeof element !== "object") return false;
  const tag = (element.tagName ?? "").toUpperCase();
  if (tag === "BUTTON" || tag === "A" || tag === "INPUT" || tag === "SUMMARY") return true;
  const role = element.getAttribute?.("role");
  return role !== null && role !== undefined && SPACE_ROLES.has(role);
}

/** The action of a key press, or null when the press is not a shortcut. */
export function shortcutFor(event: KeyLike): ShortcutAction | null {
  if (isTextField(event.target)) return null;
  if (event.altKey && !event.ctrlKey && !event.metaKey && !event.repeat) {
    const digit = /^Digit([1-3])$/.exec(event.code ?? "")?.[1] ?? (/^[1-3]$/.test(event.key) ? event.key : undefined);
    return digit ? (`layout-${digit}` as ShortcutAction) : null;
  }
  if (event.ctrlKey || event.altKey || event.metaKey) return null;
  switch (event.key) {
    case "ArrowLeft":
    case "ArrowRight": {
      if (takesArrows(event.target)) return null;
      const back = event.key === "ArrowLeft";
      return event.shiftKey ? (back ? "instant-back-long" : "instant-forward-long") : back ? "instant-back" : "instant-forward";
    }
    case "Escape":
      return event.repeat ? null : "instant-release";
    case " ":
    case "Spacebar":
      return takesSpace(event.target) || event.repeat ? null : "toggle-pause";
    case ".":
      return "step";
    case "+":
    case "=":
      return "faster";
    case "-":
    case "−":
    case "_":
      return "slower";
    case "?":
      return "help";
    case "g":
    case "G":
      return event.repeat ? null : "glossary";
    default:
      return null;
  }
}

/**
 * Listens for the shortcuts on a window; returns the function that stops listening. `run` returns false when the
 * key was not taken after all (Esc with no instant to let go): its default action is then left alone.
 */
export function installShortcuts(
  target: Pick<Window, "addEventListener" | "removeEventListener">,
  run: (action: ShortcutAction) => unknown,
): () => void {
  const onKey = (event: KeyboardEvent): void => {
    const action = shortcutFor(event);
    if (!action) return;
    // A key some control already took (an arrow in a list, Esc in a dialog) is not the instant's.
    if (action.startsWith("instant-") && event.defaultPrevented) return;
    if (run(action) === false) return;
    event.preventDefault();
  };
  target.addEventListener("keydown", onKey);
  return () => target.removeEventListener("keydown", onKey);
}
