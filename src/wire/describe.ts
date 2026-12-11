import { readRecord, writeRecord, type Record } from "./records.js";
import { scan, type Revision } from "./frames.js";

export interface Rebaked {
  originalBytes: number;
  transformed: Buffer;
  count: number;
  startSequence: number;
  endSequence: number;
  losses: { sequence: number; reason: string }[];
}

function legacy(record: Record): boolean {
  return record.kind !== "sample" || record.reading === null ||
    record.reading > -32768 && record.reading <= 32767;
}

export function convert(input: Buffer, revision: Revision, budget: number): Rebaked {
  if (revision !== 1 && revision !== 2) throw new Error("unknown target revision");
  const scanned = scan(input, budget);
  if (scanned.faults.length) throw new Error("source has unreadable byte ranges");
  const output: Buffer[] = [];
  const losses: Rebaked["losses"] = [];
  let previous = 0;
  for (const row of scanned.frames) {
    if (row.sequence <= previous) throw new Error("cannot convert non-increasing source sequences");
    previous = row.sequence;
    const record = readRecord(row);
    if (revision === 1 && !legacy(record)) {
      losses.push({ sequence: row.sequence, reason: "reading cannot be represented in legacy format" });
      continue;
    }
    output.push(writeRecord(record, row.sequence, revision));
  }
  return {
    originalBytes: input.length,
    transformed: losses.length ? Buffer.alloc(0) : Buffer.concat(output),
    count: output.length,
    startSequence: scanned.frames.at(0)?.sequence ?? 0,
    endSequence: scanned.frames.at(-1)?.sequence ?? 0,
    losses,
  };
}
