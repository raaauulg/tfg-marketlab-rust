# Studies

A study turns the quanta of one feed into a few numeric outputs, one value per output per quantum. Studies
run in the page, on whatever source feeds it (synthetic market, simulation server, real tape), and every
output has a state: defined, warming (with progress) or unavailable on this source.

## Pieces

| File | Role |
| --- | --- |
| `types.ts` | `StudyDefinition`, `StudyInstance`, `StudyInput`, `StudySource` and the output, preset, view and alert shapes |
| `registry.ts` | Collects every `./<id>/index.ts` whose default export is a definition (`import.meta.glob`) |
| `engine.ts` | One `StudyRun` per (feed, study, parameters); `acquire` / `release`; pushes each quantum to every run |
| `run.ts` | Keeps the history of each output (`MirrorRing`), the progress and the notes of one run |
| `adapter.ts` | Builds a `StudyInput` from the feed store at the end of every quantum and times the studies |
| `live.ts` | The engine, adapter and alert engine of the session shown in the application |
| `book.ts` | Helpers on the book (depth within a band, levels, two-sided check) |
| `ui/` | The generic study panel, the chart renderer, tiles helpers and formatting; `ui/labels.ts` places the labels of a chart (marks and thresholds) without overlaps, off the legend and off the latest stretch of the series |
| `testing/` | Hand-made inputs, a recorded synthetic session, the golden comparison with the offline pipeline |
| `dev/` | Test page: strip, two charts and the alerts panel on the synthetic market |

The clock is the one of the offline pipeline: the value of quantum `q` is computed with what is known at the
end of `q` (the step `q + 1` of the pipeline). A study that reproduces a published feature must match it bit
for bit on the golden fixture (`golden.test.ts`), or document where and why it differs.

## Adding a study

1. Create `src/studies/<id>/index.ts` with a default export:

```ts
// <Name>: what it measures, the exact formula, windows and units, and where it differs from the reference.

import type { StudyDefinition } from "../types";

const definition: StudyDefinition = {
  id: "<id>",
  order: 100, // position in the strip and in menus
  title: "study.<key>.title",
  short: "study.<key>.short",
  params: [{ id: "windowS", label: "study.param.windowS", default: 60, min: 1, max: 3600, step: 1 }],
  presets: [{ id: "default", label: "study.preset.default", params: { windowS: 60 } }],
  outputs: [
    // needs: what the source must provide ("orderCounts", "reference"); otherwise the output is unavailable.
    { id: "x", label: "study.<key>.out.x", unit: "ratio", decimals: 2, range: [-1, 1] },
  ],
  views: [{ id: "x", label: "study.<key>.out.x", outputs: ["x"] }],
  primary: ["x"], // shown in the tile
  alerts: [
    {
      id: "<id>-high",
      name: "alert.rule.<key>",
      mode: "all",
      conditions: [{ output: "x", abs: true, op: "gt", threshold: { kind: "absolute", value: 0.8 } }],
      sustainS: 2,
      cooldownS: 30,
      severity: "warning",
      enabled: false,
      published: false, // true only when the threshold comes from a published document
    },
  ],
  create(params, source) {
    const window = Math.max(1, Math.round((params.windowS * 1e9) / source.quantumNs));
    let seen = 0;
    return {
      update(input, values, progress) {
        // Called once per quantum, in order. Write every output: NaN when there is no value.
        seen++;
        values[0] = Number.NaN;
        progress[0] = Math.min(1, seen / window); // 1 = defined
      },
    };
  },
};

export default definition;
```

2. Add its strings to `src/i18n/studies.es.ts` and `studies.en.ts` (same keys; `tsc` fails if one is missing).
3. Add `src/panels/study-<id>/index.tsx` with `export default studyPanel("<id>");` and its entry in
   `src/content/panel-help.{es,en}.json` (title, what, how, units, note, glossary terms).
4. Write `src/studies/<id>/<id>.test.ts`: a hand case with values worked out on paper (`testing/harness.ts`),
   a batch reference on the recorded session (`testing/session.ts`) and the warm-up. If the study reproduces
   a feature of the offline pipeline, add it to the golden comparison.
5. Check the cost: `npx vitest run src/studies/perf.test.ts --silent=false` prints the cost per quantum of
   every study. All studies together must stay well under 0.5 ms per quantum.

Rules for `update`: no allocation per quantum (preallocate rings and arrays in `create`), no look-ahead,
no wall-clock time, and the same output for the same input sequence however the quanta are framed. Outputs
that change only when an event ends set `event: true` and the instance reports `events()`, so an alert on
them fires once per event. Notes (`notes()`) explain a degraded value, for instance an estimated parameter.
