import { describe, expect, it } from "vitest";
import { paintedText, placeholderProblems, renderScreen, resultsIn } from "../validation/kit/staticRender";
import { FilteringStatic } from "./FilteringScreen";
import { fillPercent, rulesGrossRange, tableEntries } from "./model";

const pct = (fraction: number) => {
  const p = fillPercent(fraction);
  return p.value.toFixed(p.decimals);
};

describe("Filtrado: sentinels in the published data", () => {
  it("passive fill by entry and environment, as the track reports publish it (not the range of an earlier summary)", async () => {
    const { mlfilter: m } = await resultsIn("es");
    const byEntry = Object.fromEntries(m.acceptance.passiveFill.byEntry.map((e) => [e.entry, e.fraction]));
    expect(["R1", "R2", "R3"].map((env) => pct(byEntry.t2_T5_x![env as "R1"]))).toEqual(["44.7", "1.00", "0.23"]);
    expect(["R1", "R2", "R3"].map((env) => pct(byEntry.t3_T4![env as "R1"]))).toEqual(["78.0", "67.1", "27.2"]);
  });

  it("the cost, the gross edge of the rules, the table entries and the dislocation rule", async () => {
    const { mlfilter: m } = await resultsIn("es");
    expect(m.costs.roundTrip.find((r) => r.fee === "vip9")).toMatchObject({ takerTaker: 4.6, makerTaker: 3.4, makerMaker: 2.2 });
    expect(rulesGrossRange(m, "R3")).toEqual([1.22, 1.43]);
    expect(tableEntries(m).map((g) => g.entries)).toEqual([
      ["T3", "t0_T3", "t1_T3", "t2_T3", "t3_T3"],
      ["T4", "t0_T4", "t1_T4", "t2_T4", "t3_T4", "t1_T4_gap"],
      ["T5", "t0_T5", "t1_T5", "t2_T5", "t3_T5"],
    ]);
    const r3 = m.dislocation.byEnv.find((r) => r.env === "R3")!;
    expect(r3.pnlVip9.value.toFixed(2)).toBe("6.04");
  });
});

describe("Filtrado: sentinels in the painted text", () => {
  it("Spanish, VIP9 and R3", async () => {
    const data = await resultsIn("es");
    const html = renderScreen(FilteringStatic, { data });
    const text = paintedText(html);
    for (const figure of ["44,7 %", "1,00 %", "0,23 %", "78,0 %", "67,1 %", "27,2 %"]) expect(text).toContain(figure);
    expect(text).toContain("75 · 69 %");
    expect(text).toContain("sin dato publicado en R3");
    expect(text).not.toMatch(/45–78|0,2–27/);
    expect(text).toContain("4,6 pb como tomador");
    expect(text).toContain("1,2–1,4 pb por operación · R3");
    expect(text).toContain("+6,04 [2,54; 10,24]");
    expect(text).toContain("no acepta nada");
    expect(text).toContain("Todas las mejoras tienen p < 0,0001.");
    expect(text).toContain("0,07–0,5");
    // The texts give the passive fill of the table, with its precision.
    expect(text).toContain("pasa del 44,7 % al 1,00 % y al 0,23 %");
    expect(text).toContain("44,7 % → 1,00 % → 0,23 %");
    expect(text).toContain("sin filtrar: −1303 pb por ventana");
    // The quantiles carry their values as labels of their points.
    expect(html).toContain('aria-label="T5, 0,1 % superior: 1,13 pb"');
    // The foot of the net P&L cites where «6–9» is written.
    expect(html).toMatch(/data-testid="res-filter-net-pnl"[\s\S]*?track0-metalabel\/RESULTS\.md[\s\S]*?<\/footer>/);
    expect(placeholderProblems(html)).toEqual([]);
  });

  it("Spanish with no fee: the cost lines and the net P&L follow the fee table", async () => {
    const data = await resultsIn("es");
    const html = renderScreen(FilteringStatic, { data, choice: { fee: "zero", env: "R3" } });
    const text = paintedText(html);
    expect(text).toContain("ida y vuelta sin comisión");
    expect(text).toContain("PnL neta por entrada y entorno Sin comisión");
    expect(text).toContain("sin filtrar: +205 pb por ventana");
    expect(placeholderProblems(html)).toEqual([]);
  });

  it("English", async () => {
    const data = await resultsIn("en");
    const html = renderScreen(FilteringStatic, { data });
    const text = paintedText(html);
    for (const figure of ["44.7 %", "1.00 %", "0.23 %", "78.0 %", "67.1 %", "27.2 %"]) expect(text).toContain(figure);
    expect(text).toContain("4.6 bp as taker");
    expect(text).toContain("+6.04 [2.54; 10.24]");
    expect(placeholderProblems(html)).toEqual([]);
  });
});
