import type { Envelope } from "../evidence/package.js";
import type { Window, Zone } from "./windows.js";

export interface Change {
  zone: number;
  from: number;
  to: number;
  action: "new" | "lost" | "retained" | "changed";
  before: { minimum: number; maximum: number } | null;
  after: { minimum: number; maximum: number } | null;
}

function endpoint(windows: Window[], boundaries: Set<number>): void {
  let last = -1;
  for (const window of windows) {
    if (window.from < last || window.from >= window.to) throw new Error("invalid receipt window order");
    boundaries.add(window.from);
    boundaries.add(window.to);
    last = window.to;
  }
}

function within(windows: Window[], index: number, time: number): [Window | undefined, number] {
  while (index < windows.length && time >= windows[index].to) index++;
  return [time >= (windows[index]?.from ?? Infinity) ? windows[index] : undefined, index];
}

function snapshot(window: Window | undefined): Change["before"] {
  return window ? { minimum: window.minimum, maximum: window.maximum } : null;
}

function same(before: Change["before"], after: Change["after"]): boolean {
  return before?.minimum === after?.minimum && before?.maximum === after?.maximum;
}

function compareZone(zone: number, oldZone: Zone | undefined, newZone: Zone | undefined): Change[] {
  const before = oldZone?.windows ?? [];
  const after = newZone?.windows ?? [];
  const endpoints = new Set<number>();
  endpoint(before, endpoints);
  endpoint(after, endpoints);
  const ticks = [...endpoints].sort((a, b) => a - b);
  const changes: Change[] = [];
  let a = 0;
  let b = 0;
  for (let i = 0; i + 1 < ticks.length; i++) {
    const from = ticks[i];
    const to = ticks[i + 1];
    const [lo, atA] = within(before, a, from);
    const [hi, atB] = within(after, b, from);
    a = atA;
    b = atB;
    if (!lo && !hi) continue;
    const oldSummary = snapshot(lo);
    const newSummary = snapshot(hi);
    const action = !lo ? "new" : !hi ? "lost" : same(oldSummary, newSummary) ? "retained" : "changed";
    const previous = changes.at(-1);
    if (previous && previous.to === from && previous.action === action &&
        same(previous.before, oldSummary) && same(previous.after, newSummary)) {
      previous.to = to;
    } else {
      changes.push({ zone, from, to, action, before: oldSummary, after: newSummary });
    }
  }
  return changes;
}

export function compare(before: Envelope, after: Envelope): Change[] {
  if (before.receipt.run !== after.receipt.run) throw new Error("cannot compare different runs");
  const known = new Map(before.receipt.report.zones.map(z => [z.zone, z]));
  const incoming = new Map(after.receipt.report.zones.map(z => [z.zone, z]));
  const numbers = [...new Set([...known.keys(), ...incoming.keys()])].sort((a, b) => a - b);
  return numbers.flatMap(zone => compareZone(zone, known.get(zone), incoming.get(zone)));
}
