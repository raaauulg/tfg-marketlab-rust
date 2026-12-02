import { describe, expect, it } from "vitest";
import { installShortcuts, shortcutFor, type ShortcutAction } from "./shortcuts";
import { nextSpeed, sortedSpeeds } from "./speeds";

const element = (tagName: string, attributes: Record<string, string> = {}, extra: Record<string, unknown> = {}) => ({
  tagName,
  getAttribute: (name: string) => attributes[name] ?? null,
  ...extra,
});

describe("shortcuts", () => {
  it("maps the keys of the contract", () => {
    const body = element("BODY");
    expect(shortcutFor({ key: " ", target: body })).toBe("toggle-pause");
    expect(shortcutFor({ key: ".", target: body })).toBe("step");
    expect(shortcutFor({ key: "+", target: body })).toBe("faster");
    expect(shortcutFor({ key: "=", target: body })).toBe("faster");
    expect(shortcutFor({ key: "-", target: body })).toBe("slower");
    expect(shortcutFor({ key: "−", target: body })).toBe("slower");
    expect(shortcutFor({ key: "?", target: body })).toBe("help");
    expect(shortcutFor({ key: "g", target: body })).toBe("glossary");
    expect(shortcutFor({ key: "x", target: body })).toBeNull();
  });

  it("stays quiet in text fields and with modifiers", () => {
    for (const target of [
      element("INPUT", { type: "text" }),
      element("INPUT", {}, { type: "search" }),
      element("TEXTAREA"),
      element("SELECT"),
      element("DIV", {}, { isContentEditable: true }),
      element("DIV", { role: "textbox" }),
    ]) {
      for (const key of [" ", ".", "+", "-", "?", "g"]) expect(shortcutFor({ key, target })).toBeNull();
    }
    expect(shortcutFor({ key: "g", ctrlKey: true, target: element("BODY") })).toBeNull();
    expect(shortcutFor({ key: "+", metaKey: true, target: element("BODY") })).toBeNull();
    expect(shortcutFor({ key: ".", altKey: true, target: element("BODY") })).toBeNull();
  });

  it("switches the layout with Alt 1–3, by the physical key", () => {
    const body = element("BODY");
    expect(shortcutFor({ key: "1", code: "Digit1", altKey: true, target: body })).toBe("layout-1");
    expect(shortcutFor({ key: "™", code: "Digit2", altKey: true, target: body })).toBe("layout-2");
    expect(shortcutFor({ key: "3", altKey: true, target: body })).toBe("layout-3");
    expect(shortcutFor({ key: "4", code: "Digit4", altKey: true, target: body })).toBeNull();
    expect(shortcutFor({ key: "1", code: "Digit1", altKey: true, ctrlKey: true, target: body })).toBeNull();
    expect(shortcutFor({ key: "1", code: "Digit1", altKey: true, target: element("INPUT", { type: "text" }) })).toBeNull();
    expect(shortcutFor({ key: "1", code: "Digit1", target: body })).toBeNull();
  });

  it("leaves Space to the controls that act on it, and never takes Tab", () => {
    expect(shortcutFor({ key: " ", target: element("BUTTON") })).toBeNull();
    expect(shortcutFor({ key: " ", target: element("DIV", { role: "radio" }) })).toBeNull();
    expect(shortcutFor({ key: " ", target: element("INPUT", { type: "range" }) })).toBeNull();
    // Other shortcuts still work from a button or a slider.
    expect(shortcutFor({ key: ".", target: element("BUTTON") })).toBe("step");
    expect(shortcutFor({ key: "+", target: element("INPUT", { type: "range" }) })).toBe("faster");
    expect(shortcutFor({ key: "Tab", target: element("BODY") })).toBeNull();
    expect(shortcutFor({ key: " ", repeat: true, target: element("BODY") })).toBeNull();
  });

  it("listens on a window and prevents the default only for shortcuts", () => {
    let listener: ((event: KeyboardEvent) => void) | null = null;
    const target = {
      addEventListener: (_type: string, callback: (event: KeyboardEvent) => void) => void (listener = callback),
      removeEventListener: () => void (listener = null),
    } as unknown as Window;
    const actions: ShortcutAction[] = [];
    const stop = installShortcuts(target, (action) => actions.push(action));
    let prevented = 0;
    const press = (key: string) => listener!({ key, target: element("BODY"), preventDefault: () => prevented++ } as unknown as KeyboardEvent);
    press(" ");
    press("Tab");
    press(".");
    expect(actions).toEqual(["toggle-pause", "step"]);
    expect(prevented).toBe(2);
    stop();
    expect(listener).toBeNull();
  });
});

describe("speeds", () => {
  it("steps through the factors, with 0 as the fastest", () => {
    const speeds = [1, 2, 5, 10, 20, 0];
    expect(sortedSpeeds([0, 5, 1])).toEqual([1, 5, 0]);
    expect(nextSpeed(speeds, 1, 1)).toBe(2);
    expect(nextSpeed(speeds, 20, 1)).toBe(0);
    expect(nextSpeed(speeds, 0, 1)).toBe(0);
    expect(nextSpeed(speeds, 0, -1)).toBe(20);
    expect(nextSpeed(speeds, 1, -1)).toBe(1);
    expect(nextSpeed(speeds, 3, 1)).toBe(5);
    expect(nextSpeed(speeds, 3, -1)).toBe(2);
  });
});

describe("shortcuts of the fixed instant", () => {
  it("← / → move it by a quantum, with Shift by a second, and Esc lets it go", () => {
    const body = element("BODY");
    expect(shortcutFor({ key: "ArrowLeft", target: body })).toBe("instant-back");
    expect(shortcutFor({ key: "ArrowRight", target: body })).toBe("instant-forward");
    expect(shortcutFor({ key: "ArrowLeft", shiftKey: true, target: body })).toBe("instant-back-long");
    expect(shortcutFor({ key: "ArrowRight", shiftKey: true, target: body })).toBe("instant-forward-long");
    expect(shortcutFor({ key: "Escape", target: body })).toBe("instant-release");
    // The arrows from a button still move the instant (a button does nothing with them).
    expect(shortcutFor({ key: "ArrowLeft", target: element("BUTTON") })).toBe("instant-back");
  });

  it("leaves the arrows to the controls that move with them, and takes nothing with Ctrl, Alt or Meta", () => {
    for (const target of [
      element("INPUT", { type: "range" }),
      element("INPUT", { type: "text" }),
      element("SELECT"),
      element("DIV", { role: "tab" }),
      element("DIV", { role: "menuitem" }),
      element("DIV", { role: "slider" }),
      element("DIV", { role: "option" }),
    ]) {
      expect(shortcutFor({ key: "ArrowLeft", target })).toBeNull();
      expect(shortcutFor({ key: "ArrowRight", shiftKey: true, target })).toBeNull();
    }
    expect(shortcutFor({ key: "ArrowLeft", ctrlKey: true, target: element("BODY") })).toBeNull();
    expect(shortcutFor({ key: "ArrowRight", altKey: true, target: element("BODY") })).toBeNull();
    expect(shortcutFor({ key: "Escape", target: element("INPUT", { type: "text" }) })).toBeNull();
    expect(shortcutFor({ key: "Escape", repeat: true, target: element("BODY") })).toBeNull();
  });

  it("does not take a key some control already took, nor one the terminal declines", () => {
    let listener: ((event: KeyboardEvent) => void) | null = null;
    const target = {
      addEventListener: (_type: string, fn: (event: KeyboardEvent) => void) => (listener = fn),
      removeEventListener: () => (listener = null),
    } as unknown as Window;
    const actions: ShortcutAction[] = [];
    const stop = installShortcuts(target, (action) => {
      actions.push(action);
      // Esc is declined (no instant to let go): its default is left alone.
      return action !== "instant-release";
    });
    let prevented = 0;
    const press = (key: string, defaultPrevented = false) =>
      listener!({ key, target: element("BODY"), defaultPrevented, preventDefault: () => prevented++ } as unknown as KeyboardEvent);
    press("ArrowLeft");
    press("ArrowLeft", true);
    press("Escape");
    expect(actions).toEqual(["instant-back", "instant-release"]);
    expect(prevented).toBe(1);
    stop();
  });
});
