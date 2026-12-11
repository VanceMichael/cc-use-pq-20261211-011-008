import type { Trial, SampleCell } from "./reconcile.js";
import type { Report, Window } from "./windows.js";

export interface ProbeSummary {
  probe: number;
  zone: number;
  seen: number;
  valid: number;
  minimum: number | null;
  maximum: number | null;
  missing: number;
  longestInterrupted: { from: number; to: number } | null;
}

export interface ZoneSummary {
  zone: number;
  expected: number;
  confirmed: number;
  interiorGaps: [number, number][];
  longestConfirmed: [number, number] | null;
}
export interface Quality {
  run: number;
  probes: ProbeSummary[];
  zones: ZoneSummary[];
  warnings: string[];
}

function update(summary: ProbeSummary, cells: SampleCell[], cadence: number): void {
  let interruption: ProbeSummary["longestInterrupted"] = null;
  for (const cell of cells) {
    summary.seen++;
    if (cell.state !== "ok") {
      summary.missing++;
      if (!interruption || interruption.to !== cell.at) {
        interruption = { from: cell.at, to: cell.at + cadence };
      } else {
        interruption.to += cadence;
      }
      if (!summary.longestInterrupted ||
          interruption.to - interruption.from > summary.longestInterrupted.to - summary.longestInterrupted.from) {
        summary.longestInterrupted = { ...interruption };
      }
      continue;
    }
    interruption = null;
    summary.valid++;
    const value = cell.value!;
    summary.minimum = Math.min(summary.minimum ?? value, value);
    summary.maximum = Math.max(summary.maximum ?? value, value);
  }
}

function gapList(windows: Window[]): [number, number][] {
  const ranges: [number, number][] = [];
  for (let i = 1; i < windows.length; i++) {
    if (windows[i - 1].to < windows[i].from) {
      ranges.push([windows[i - 1].to, windows[i].from]);
    }
  }
  return ranges;
}

function longest(windows: Window[]): [number, number] | null {
  let range: Window | undefined;
  for (const row of windows) {
    if (!range || row.to - row.from > range.to - range.from) range = row;
  }
  return range ? [range.from, range.to] : null;
}

export function quality(trial: Trial, report: Report): Quality {
  const result: Quality = { run: trial.run, probes: [], zones: [], warnings: [] };
  if (!trial.plan) return { ...result, warnings: ["trial plan unavailable"] };
  const { cadence, start, finish } = trial.plan;
  const byProbe = new Map<number, SampleCell[]>();
  for (const cell of trial.cells) {
    const found = byProbe.get(cell.probe);
    if (found) found.push(cell);
    else byProbe.set(cell.probe, [cell]);
  }
  for (const probe of trial.probes) {
    const summary: ProbeSummary = {
      probe: probe.probe, zone: probe.zone, seen: 0, valid: 0,
      minimum: null, maximum: null, missing: 0, longestInterrupted: null,
    };
    update(summary, byProbe.get(probe.probe) ?? [], cadence);
    result.probes.push(summary);
    if (!summary.valid) result.warnings.push("no usable readings for probe " + probe.probe);
  }
  for (const zone of report.zones) {
    const expected = (finish - start) / cadence;
    const confirmed = zone.windows.reduce((total, w) => total + (w.to - w.from) / cadence, 0);
    result.zones.push({
      zone: zone.zone, expected, confirmed, interiorGaps: gapList(zone.windows), longestConfirmed: longest(zone.windows),
    });
    if (expected !== confirmed) result.warnings.push("incomplete time coverage for zone " + zone.zone);
  }
  return result;
}
