import { describe, expect, it } from "vitest";
import { criteriaStrip } from "./blocks/Criteria";
import { realDayRange } from "./blocks/PassThrough";
import { shownData } from "./blocks/RealVsModel";
import { paintedText, placeholderProblems, renderScreen, resultsIn } from "./kit/staticRender";
import { failingDomainClaims, ValidationStatic } from "./ValidationScreen";

describe("Validación: sentinels in the published data", () => {
  it("18 of 21 criteria, 8 design windows, the four named cards", async () => {
    const { validation: v } = await resultsIn("es");
    expect([v.criteria.withinBand, v.criteria.total, v.criteria.designWindows, v.criteria.allowedWindowsOut]).toEqual([18, 21, 8, 2]);
    expect(v.criteria.bandsPublished).toBe(false);
    expect(v.criteria.cards.map((c) => [c.id, c.status, c.bandPublished])).toEqual([
      ["F0-1", "fail", true],
      ["sign_acf_10_100", "fail", true],
      ["spread_1tick_fraction", "fail", false],
      ["acf1_r10s", "pass_at_limit", false],
    ]);
    const strip = criteriaStrip(v);
    expect(strip).toHaveLength(21);
    expect(strip.filter((c) => c.kind === "within")).toHaveLength(17);
    expect(strip.filter((c) => c.kind === "limit").map((c) => c.id)).toEqual(["acf1_r10s"]);
    expect(strip.filter((c) => c.kind === "out")).toHaveLength(3);
  });

  it("pass-through at 1, 10 and 60 s, the day range at 1 s and the failing claims of the domain", async () => {
    const { validation: v } = await resultsIn("es");
    expect(v.passThrough.rows.map((r) => [r.horizonS, r.model.value, r.real.value])).toEqual([
      [1, 0.443, 0.761],
      [10, 0.842, 0.918],
      [60, 0.952, 0.976],
    ]);
    expect(v.passThrough.rows[0]!.model.ci95).toEqual([0.428, 0.455]);
    expect(realDayRange(v)).toEqual([0.73, 0.81]);
    expect(failingDomainClaims(v)).toEqual(["A1", "A4"]);
    expect(v.status.outOfSample.windows).toBe(83);
    expect(v.moments.rows).toHaveLength(17);
    // Where the card gives the prototype, a headline and the Rust engine, the cell shows the Rust engine.
    const beta1 = v.realVsModel.rows.find((r) => r.id === "beta_1s")!;
    expect(shownData(beta1.model).map((d) => d.id)).toEqual(beta1.model.some((d) => d.id === "rust") ? ["rust"] : beta1.model.map((d) => d.id));
  });
});

describe("Validación: sentinels in the painted text", () => {
  it("Spanish", async () => {
    const data = await resultsIn("es");
    const html = renderScreen(ValidationStatic, { data });
    // The foot of the moments cites the section of each figure of its texts (±13 % is in §4, 618,0 in §8).
    expect(html).toMatch(/data-testid="res-validation-moments"[\s\S]*?docs\/CALIBRATION\.md:91[\s\S]*?<\/footer>/);
    const text = paintedText(html);
    expect(text).toContain("18 / 21");
    expect(text).toContain("18 de 21 criterios · 8 ventanas de diseño");
    expect(text).toContain("No confirmado fuera de muestra");
    expect(text).toContain("A1 y A4 fallan · 83 ventanas");
    expect(text).toContain("Holdout sellado pendiente");
    expect(text).toContain("Falla · 7 de 8 fuera");
    expect(text).toContain("Al límite · 2 de 8 fuera");
    expect(text).toContain("Banda no publicada · sin cifras con las que comparar");
    expect(text).toContain("techo de la banda, citado en la ficha: 5,146");
    expect(text).toContain("banda citada en la ficha: 0,521–0,743");
    expect(text).toContain("0,443 [0,428; 0,455]");
    expect(text).toContain("0,761 · días 0,73–0,81");
    expect(text).toContain("Fuera de muestra · afirmaciones A1–A8");
    expect(text).toContain("Error estandarizado de 17 momentos");
    expect(text).toContain("0 de 12");
    expect(text).toContain("Para qué sirve el modelo");
    expect(text).toContain("Y para qué no");
    // Segments: pass-through, depth and |mid − V| by segment, with tracking and stability.
    expect(text).toContain("Segmentos · transmisión, profundidad y |mid − V|");
    expect(text).toContain("Fuera de muestra 0,447 / 0,728 0,835 / 0,916 0,956 / 0,979 1,52 / 7,7 / 15,1 0,63 / 1,63 pb 79 de 83");
    expect(text).toContain("Diseño 0,447 / 0,700 0,835 / 0,898 0,953 / 0,973 1,19 / 6,5 / 13,5 0,62 / 2,06 pb 29 de 30");
    expect(text).toContain("pasa de 0,121 a 0,203");
    expect(text).toContain("2,06 pb con la semilla de la campaña");
    // A group of values keeps the precision of its table: 1,110 (not 1,11).
    expect(text).toContain("0,699 / 0,983 / 1,110 / 0,036 pb");
    // The circumflex of θ̂ is drawn on its letter; the text keeps the whole sequence for assistive technology.
    expect(html).toContain('class="ml-res-hat" role="img" aria-label="θ̂"');
    expect(text).not.toContain("θ̂");
    expect(placeholderProblems(html)).toEqual([]);
    // The table of the 21 criteria with their bands is not published and is not brought in.
    expect(html).not.toMatch(/data-testid="val-criterion-(?!F0-1|sign_acf_10_100|spread_1tick_fraction|acf1_r10s)/);
  });

  it("English", async () => {
    const data = await resultsIn("en");
    const html = renderScreen(ValidationStatic, { data });
    const text = paintedText(html);
    expect(text).toContain("18 / 21");
    expect(text).toContain("18 of 21 criteria · 8 design windows");
    expect(text).toContain("A1 and A4 fail · 83 windows");
    expect(text).toContain("0.443 [0.428; 0.455]");
    expect(text).toContain("band ceiling, cited in the card: 5.146");
    expect(text).toContain("Out of sample 0.447 / 0.728 0.835 / 0.916 0.956 / 0.979 1.52 / 7.7 / 15.1 0.63 / 1.63 bp 79 of 83");
    expect(text).not.toMatch(/\d,\d{1,2}\b(?!\d)/);
    expect(placeholderProblems(html)).toEqual([]);
  });
});
