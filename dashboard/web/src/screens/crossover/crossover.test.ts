import { describe, expect, it } from "vitest";
import { paintedText, placeholderProblems, renderScreen, resultsIn } from "../validation/kit/staticRender";
import { placesText } from "./blocks/Rankings";
import { CrossoverStatic } from "./CrossoverScreen";
import { pnlOf as filterPnlOf } from "../mlfilter/model";
import { concordanceOf, concordancePairs, decompositionRows, executionCell, hypothesis, inactive, pnlCsv, pnlOf, rankingRow, rankOf, withPreciseBases } from "./model";

describe("Cruce: sentinels in the published data", () => {
  it("ρ(R2, R3) = 0,941 with VIP9 and the four verdicts", async () => {
    const { xover: x } = await resultsIn("es");
    const h1 = hypothesis(x, "H1");
    expect(h1.estimate.value.toFixed(3)).toBe("0.941");
    expect(h1.estimate.ci95!.map((v) => v.toFixed(3))).toEqual(["0.931", "0.963"]);
    expect(concordanceOf(x, "vip9", "R2~R3")!.spearman.value.toFixed(3)).toBe("0.941");
    expect(["H1", "H2", "H3", "H4"].map((id) => hypothesis(x, id as "H1").verdict)).toEqual(["confirmed", "confirmed", "not_confirmed", "not_confirmed"]);
    expect(x.verdicts.fee).toBe("vip9");
    expect(x.verdicts.h4).toEqual({ chosenByR1: "T1b", rankInR3: 3, regretBp: 29, rangeR3Bp: 8670 });
  });

  it("rankings, concordance pairs, P&L, decomposition and execution of the chosen fee table", async () => {
    const { xover: x } = await resultsIn("es");
    expect(x.meta.headline).toHaveLength(17);
    expect(x.meta.full).toHaveLength(22);
    const r1 = rankingRow(x, "vip9", "R1");
    const r3 = rankingRow(x, "vip9", "R3");
    expect(r1.headlineOrder[0]).toBe("T1b");
    expect(rankOf(r3, "headline", "T1b")).toBe(3);
    const pairs = concordancePairs(x, "vip9");
    expect(pairs.map((p) => p.pair)).toEqual(["R3sh2~R3", "R2~R3", "R2~R3sh2", "R1~R3sh1", "R1~R2", "R3sh1~R3", "R3sh1~R3sh2", "R1~R3"]);
    expect(Math.round(pnlOf(x, "vip9", "R1", "M1")!.value)).toBe(-34683);
    expect(inactive(pnlOf(x, "vip9", "R3", "T2")!)).toBe(true);
    const dec = decompositionRows(x, "vip9", "headline");
    expect(dec).toHaveLength(17);
    for (const row of dec) expect(row.costs + row.fidelity + row.response).toBeCloseTo(row.total, 6);
    expect(executionCell(x, "vip9", 10, "R1", "E1")).toEqual({ isBp: expect.closeTo(3.19, 2) as number, rank: 4 });
    expect(pnlCsv(x, "vip9", "full").trim().split("\n")).toHaveLength(1 + 22 * 4);
    expect(x.definitions.feeTables.find((f) => f.id === "vip9")!.spotRoundTripBp).toEqual({ takerTaker: 4.6, makerTaker: 3.4, makerMaker: 2.2 });
  });

  it("the places of a strategy are grouped by environment", () => {
    const word = (place: string, envs: string) => `${place} en ${envs}`;
    const places = [
      { env: "R1" as const, rank: 1 },
      { env: "R2" as const, rank: 1 },
      { env: "R3sh2" as const, rank: 3 },
      { env: "R3" as const, rank: 3 },
    ];
    expect(placesText("es", "y", word, places)).toBe("1.ª en R1 y R2 · 3.ª en R3sh2 y R3");
  });
});

describe("Cruce: sentinels in the painted text", () => {
  it("Spanish, VIP9 and the 17 headline strategies", async () => {
    const data = await resultsIn("es");
    const html = renderScreen(CrossoverStatic, { data });
    const text = paintedText(html);
    expect(text).toContain("ρ(R2, R3) = 0,941 [0,931; 0,963] · p (Holm) < 0,0001");
    expect(text).toContain("Δρ = 0,103 [0,078; 0,103]");
    expect(text).toContain("ρ(R3sh2, R3) = 0,971 [0,958; 0,978] · p (Holm) = 1");
    expect(text).toContain("regret de 29 pb sobre un rango de 8670 pb");
    expect(text).toContain("0,941 [0,931; 0,963] 0,794");
    expect(text).toContain("ida y vuelta en spot 4,6 · 3,4 · 2,2 pb");
    expect(text).toContain("−34 683");
    expect(text).toContain("no opera 0");
    expect(text).toContain("17.º · 9.º");
    expect(text).toContain("Exploratorio · describe solo el modelo");
    expect(text).not.toContain("Siempre con");
    // The foot of the turnover block cites where −0,968 is written.
    expect(html).toMatch(/data-testid="res-crossover-turnover"[\s\S]*?docs\/fase2\/results\/FIGURAS\.md[\s\S]*?<\/footer>/);
    expect(placeholderProblems(html)).toEqual([]);
  });

  it("Spanish with no fee and the 22 entries: the VIP9-only blocks say so", async () => {
    const data = await resultsIn("es");
    const html = renderScreen(CrossoverStatic, { data, choice: { fee: "zero", set: "full" } });
    const text = paintedText(html);
    expect(text).toContain("ida y vuelta en spot 0 · 0 · 0 pb");
    expect(text).toContain("Siempre con VIP9 · principal");
    expect(html).toContain('data-testid="xover-rank-fixed"');
    // The verdicts do not change with the fee: they are those of VIP9.
    expect(text).toContain("ρ(R2, R3) = 0,941 [0,931; 0,963]");
    expect(html).toContain('data-strategy="A0"');
    expect(placeholderProblems(html)).toEqual([]);
  });

  it("English", async () => {
    const data = await resultsIn("en");
    const html = renderScreen(CrossoverStatic, { data });
    const text = paintedText(html);
    expect(text).toContain("ρ(R2, R3) = 0.941 [0.931; 0.963] · p (Holm) < 0.0001");
    expect(text).toContain("regret of 29 bp over a range of 8,670 bp");
    expect(text).toContain("−34,683");
    expect(text).toContain("17th · 9th");
    expect(placeholderProblems(html)).toEqual([]);
  });
});

describe("Cruce and Filtrado: the unfiltered bases agree", () => {
  it("T3, T4 and T5 show the same mean and interval in both screens, from the unrounded figures", async () => {
    const data = await resultsIn("es");
    const x = withPreciseBases(data.xover, data.mlfilter);
    let compared = 0;
    for (const fee of ["retail", "vip9", "lp_rebate", "zero"] as const) {
      for (const env of ["R1", "R2", "R3sh2", "R3"] as const) {
        for (const base of ["T3", "T4", "T5"]) {
          const cross = pnlOf(x, fee, env, base)!;
          const filter = filterPnlOf(data.mlfilter, base, env, fee)!;
          expect(cross, `${base} ${env} ${fee}`).toEqual(filter);
          compared += 1;
        }
      }
    }
    expect(compared).toBe(48);
    // The case the rounded table got wrong: −20 852,49 is −20 852, not −20 853.
    const t5 = pnlOf(x, "vip9", "R1", "T5")!;
    expect(Math.round(t5.ci95![1])).toBe(-20852);
    const html = renderScreen(CrossoverStatic, { data });
    expect(paintedText(html)).toContain("[−24 837; −20 852]");
  });
});
