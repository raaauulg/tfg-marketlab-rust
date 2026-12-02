import { describe, expect, it } from "vitest";
import { en } from "./en";
import { es } from "./es";
import { createFormatters } from "./format";
import { translate } from "./index";

const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();

describe("dictionaries", () => {
  it("Spanish and English have exactly the same keys", () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(es).sort());
  });

  it("no message is empty and both languages use the same placeholders", () => {
    for (const key of Object.keys(es) as Array<keyof typeof es>) {
      expect(es[key].trim(), key).not.toBe("");
      expect(en[key].trim(), key).not.toBe("");
      expect(placeholders(en[key]), key).toEqual(placeholders(es[key]));
    }
  });

  it("fills placeholders", () => {
    expect(translate("es", "source.seed", { seed: 103 })).toBe("semilla 103");
    expect(translate("en", "source.seed", { seed: 103 })).toBe("seed 103");
  });
});

describe("formatters", () => {
  const fmtEs = createFormatters("es");
  const fmtEn = createFormatters("en");

  it("formats numbers with the separators of each language", () => {
    // Spanish: narrow no-break space between thousands, decimal comma. English: comma and point.
    expect(fmtEs.fixed(84887.2, 2)).toBe("84\u202f887,20");
    expect(fmtEn.fixed(84887.2, 2)).toBe("84,887.20");
    expect(fmtEs.fixed(85012.345, 2)).toBe("85\u202f012,35");
    expect(fmtEs.fixed(0.12, 3)).toBe("0,120");
    expect(fmtEs.fixed(1234567, 0)).toBe("1\u202f234\u202f567");
    expect(fmtEn.fixed(1234567, 0)).toBe("1,234,567");
    // Four-digit numbers stay ungrouped in Spanish.
    expect(fmtEs.fixed(8500.5, 2)).toBe("8500,50");
    expect(fmtEn.fixed(8500.5, 2)).toBe("8,500.50");
    expect(fmtEs.fixed(-1.5, 1)).toBe("−1,5");
    expect(fmtEs.fixed(Number.NaN, 2)).toBe("–");
    expect(fmtEs.fixed(0.004, 2)).toBe("0,00");
  });

  it("agrees with Intl on digits and grouping positions", () => {
    const plain = (text: string) => text.replace(/[^0-9]/g, "#");
    for (const value of [0, 9, 999, 1234, 8500.5, 12345.678, 1e6 + 0.004]) {
      const options = { minimumFractionDigits: 2, maximumFractionDigits: 2 };
      expect(plain(fmtEs.fixed(value, 2))).toBe(plain(new Intl.NumberFormat("es-ES", options).format(value)));
      expect(fmtEn.fixed(value, 2)).toBe(new Intl.NumberFormat("en-US", options).format(value));
    }
  });

  it("formats short numbers for axes with the same separators", () => {
    expect(fmtEs.compact(12345.678)).toBe("12\u202f300");
    expect(fmtEn.compact(12345.678)).toBe("12,300");
    expect(fmtEs.compact(0.0123, 2)).toBe("0,012");
    expect(fmtEs.compact(-2.5)).toBe("−2,5");
  });

  it("formats session time", () => {
    expect(fmtEs.clock(867_300_000_000)).toBe("00:14:27,3");
    expect(fmtEn.clock(867_300_000_000)).toBe("00:14:27.3");
    expect(fmtEn.clock(3_600_000_000_000 * 5 + 59_999_000_000, 3)).toBe("05:00:59.999");
    expect(fmtEs.axisTime(75)).toBe("01:15");
    expect(fmtEs.axisTime(3675)).toBe("1:01:15");
  });
});
