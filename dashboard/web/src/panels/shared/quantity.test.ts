import { describe, expect, it } from "vitest";
import { formattersFor } from "../../i18n";
import { lotDecimals, quantityText } from "./quantity";

describe("quantities of the base asset", () => {
  const es = formattersFor("es");
  const en = formattersFor("en");

  it("keeps three decimals from a thousandth up and for an empty level", () => {
    expect(lotDecimals(1e-5)).toBe(5);
    expect(quantityText(es, 1.23456, 5)).toBe("1,235");
    expect(quantityText(en, 0.001, 5)).toBe("0.001");
    expect(quantityText(es, 0, 5)).toBe("0,000");
  });

  it("never writes a positive quantity as zero while the lot has the digits", () => {
    expect(quantityText(es, 6e-5, 5)).toBe("0,00006");
    expect(quantityText(en, 1.2e-4, 5)).toBe("0.00012");
    expect(quantityText(es, 9.9e-4, 5)).toBe("0,00099");
    for (let lots = 1; lots < 100; lots++) expect(quantityText(es, lots * 1e-5, 5)).not.toMatch(/^0,0+$/);
    // never more decimals than the lot has, and as wide as «12,345» at most
    expect(quantityText(es, 1e-5, 5).length).toBeLessThanOrEqual("12,345".length + 1);
    expect(quantityText(es, 0.0004, 3)).toBe("0,000");
  });
});
