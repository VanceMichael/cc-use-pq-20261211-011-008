import type { Position } from "./collect.js";
import type { SampleCell, Trial } from "./reconcile.js";

export interface Window {
  zone: number;
  from: number;
  to: number;
  minimum: number;
  maximum: number;
  checked: number;
  evidence: Position[];
}
export interface Zone {
  zone: number;
  probes: number[];
  windows: Window[];
  interruption: Record<string, number>;
}
export interface Report {
  run: number;
  zones: Zone[];
  canIssue: boolean;
  problems: string[];
}

function positionKey(value: Position): string {
  return value.volume + ":" + value.offset;
}

function add(window: Window, cells: SampleCell[], to: number, evidence: Map<string, Position>): void {
  window.to = to;
  for (const cell of cells) {
    const value = cell.value!;
    window.minimum = Math.min(window.minimum, value);
    window.maximum = Math.max(window.maximum, value);
    window.checked++;
    for (const ref of cell.refs) evidence.set(positionKey(ref), ref);
  }
}

function start(zone: number, at: number): Window {
  return { zone, from: at, to: at, minimum: Infinity, maximum: -Infinity, checked: 0, evidence: [] };
}

export function summarize(trial: Trial): Report {
  const report: Report = { run: trial.run, zones: [], canIssue: false, problems: [...trial.errors] };
  if (!trial.plan) return report;
  const { start: first, finish, cadence } = trial.plan;
  const probes = new Map<number, number[]>();
  for (const probe of trial.probes) {
    const group = probes.get(probe.zone);
    if (group) group.push(probe.probe);
    else probes.set(probe.zone, [probe.probe]);
  }
  const cells = new Map<string, SampleCell[]>();
  for (const cell of trial.cells) {
    const key = cell.zone + ":" + cell.at;
    const group = cells.get(key);
    if (group) group.push(cell);
    else cells.set(key, [cell]);
  }
  for (const [number, group] of [...probes.entries()].sort(([a], [b]) => a - b)) {
    const zone: Zone = { zone: number, probes: group, windows: [], interruption: {} };
    let active: Window | undefined;
    const evidence = new Map<string, Position>();
    const flush = () => {
      if (!active) return;
      active.evidence = [...evidence.values()].sort((a, b) => a.volume.localeCompare(b.volume) || a.offset - b.offset);
      zone.windows.push(active);
      active = undefined;
      evidence.clear();
    };
    for (let at = first; at < finish; at += cadence) {
      const slice = cells.get(number + ":" + at) ?? [];
      const failed = slice.filter(cell => cell.state !== "ok");
      if (slice.length !== group.length || failed.length) {
        flush();
        for (const cell of failed) {
          zone.interruption[cell.state] = (zone.interruption[cell.state] ?? 0) + 1;
        }
        if (slice.length !== group.length) {
          zone.interruption.unassigned = (zone.interruption.unassigned ?? 0) + group.length - slice.length;
        }
        continue;
      }
      active ??= start(number, at);
      add(active, slice, at + cadence, evidence);
    }
    flush();
    report.zones.push(zone);
  }
  report.canIssue = report.problems.length === 0 && !!trial.seal && report.zones.some(z => z.windows.length > 0);
  return report;
}
