import { writeRecord, type Record } from "../src/wire/records.js";
import type { Volume } from "../src/trials/collect.js";

export const run = 19;
export const plan = { kind: "open", run, epoch: 3, start: 10, finish: 22, cadence: 4 } as const;
const a = { kind: "sensor", run, probe: 1, zone: 5, divisor: 10, min: -300, max: 300 } as const;
const b = { kind: "sensor", run, probe: 2, zone: 5, divisor: 2, min: -100, max: 100 } as const;
const c = { kind: "sensor", run, probe: 3, zone: 6, divisor: 5, min: -300, max: 300 } as const;

export function records(): Record[] {
  return [
    plan, a, b, c,
    { kind: "zero", run, probe: 1, at: 9, bias: 5 },
    { kind: "zero", run, probe: 2, at: 9, bias: -2 },
    { kind: "zero", run, probe: 3, at: 9, bias: 0 },
    { kind: "sample", run, probe: 1, at: 10, reading: 0 },
    { kind: "sample", run, probe: 2, at: 10, reading: 2 },
    { kind: "sample", run, probe: 3, at: 10, reading: 10 },
    { kind: "sample", run, probe: 1, at: 14, reading: 35 },
    { kind: "sample", run, probe: 2, at: 14, reading: 14 },
    { kind: "sample", run, probe: 3, at: 14, reading: 15 },
    { kind: "sample", run, probe: 1, at: 18, reading: 45 },
    { kind: "sample", run, probe: 2, at: 18, reading: 18 },
    { kind: "sample", run, probe: 3, at: 18, reading: 20 },
    { kind: "seal", run, finish: 22, expected: 9 },
  ];
}

export function volume(label: string, rows: Record[]): Volume {
  return { label, bytes: Buffer.concat(rows.map((row, index) => writeRecord(row, index + 1, index % 2 ? 1 : 2))) };
}
