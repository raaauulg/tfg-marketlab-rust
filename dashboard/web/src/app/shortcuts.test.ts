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
