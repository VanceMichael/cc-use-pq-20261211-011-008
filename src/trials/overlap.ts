import type { Window } from "./windows.js";
import type { Trial } from "./reconcile.js";

export interface Agreement {
  run: number;
  left: number;
  right: number;
  at: number;
  to: number;
  leftStates: Map<number, number>;
  rightStates: Map<number, number>;
  spreads: { probe: number; difference: number }[];
  missing: number[];
  state: "confirmed" | "insufficient" | "disagreement";
}

export interface Continuity {
  intervals: Agreement[];
  contiguous: [number, number][];
  considered: number;
}

function values(group: Trial["cells"], zone: number) {
  const time = new Map<number, Map<number, number>>();
  for (const cell of group) {
    if (cell.zone !== zone || cell.state !== "ok" || cell.value === null) continue;
    let collection = time.get(cell.at);
    if (!collection) {
      collection = new Map();
      time.set(cell.at, collection);
    }
    collection.set(cell.probe, cell.value);
  }
  return time;
}

function covering(windows: Window[], from: number, to: number): boolean {
  let head = 0;
  let tail = windows.length;
  while (head < tail) {
    const middle = head + Math.floor((tail - head) / 2);
    if (windows[middle].to <= from) head = middle + 1;
    else tail = middle;
  }
  return !!windows[head] && windows[head].from <= from && windows[head].to >= to;
}

export function overlap(
  reference: Trial, observed: Trial,
  first: { zone: number; windows: Window[] }, second: { zone: number; windows: Window[] },
  request: { pairs: { reference: number; observed: number }[]; tolerance: number; from: number; to: number },
): Continuity {
  if (!reference.plan || !observed.plan || reference.run !== observed.run ||
      reference.plan.cadence !== observed.plan.cadence ||
      (reference.plan.start - observed.plan.start) % reference.plan.cadence !== 0) {
    throw new Error("measuring grids are incompatible");
  }
  const { cadence, start } = reference.plan;
  const { from, to, tolerance, pairs } = request;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || from >= to ||
      (from - start) % cadence || (to - from) % cadence || (to - from) / cadence > 10_000 ||
      !Number.isFinite(tolerance) || tolerance < 0 || !pairs.length || pairs.length > 64) {
    throw new Error("invalid comparison window");
  }
  const a = new Set(reference.probes.filter(row => row.zone === first.zone).map(row => row.probe));
  const b = new Set(observed.probes.filter(row => row.zone === second.zone).map(row => row.probe));
  const linkedA = new Set<number>();
  const linkedB = new Set<number>();
  for (const pair of pairs) {
    if (!a.has(pair.reference) || !b.has(pair.observed) || linkedA.has(pair.reference) || linkedB.has(pair.observed)) {
      throw new Error("invalid or repeated probe mapping");
    }
    linkedA.add(pair.reference);
    linkedB.add(pair.observed);
  }
  const left = values(reference.cells, first.zone);
  const right = values(observed.cells, second.zone);
  const intervals: Agreement[] = [];
  const contiguous: [number, number][] = [];
  for (let at = from; at < to; at += cadence) {
    const end = at + cadence;
    const leftStates = left.get(at) ?? new Map();
    const rightStates = right.get(at) ?? new Map();
    const missing = [];
    const spreads = [];
    for (const pair of pairs) {
      const av = leftStates.get(pair.reference);
      const bv = rightStates.get(pair.observed);
      if (av === undefined || bv === undefined) missing.push(pair.reference);
      else spreads.push({ probe: pair.reference, difference: Math.abs(av - bv) });
    }
    const matches = !missing.length && covering(first.windows, at, end) && covering(second.windows, at, end);
    const state = !matches ? "insufficient" : spreads.some(x => x.difference > tolerance) ? "disagreement" : "confirmed";
    const interval: Agreement = {
      run: reference.run, left: first.zone, right: second.zone, at, to: end,
      leftStates, rightStates, spreads, missing, state,
    };
    intervals.push(interval);
    if (state === "confirmed") {
      const last = contiguous.at(-1);
      if (last?.[1] === at) last[1] = end;
      else contiguous.push([at, end]);
    }
  }
  return { intervals, contiguous, considered: intervals.length };
}
