import { encode, type Frame, type Revision } from "./frames.js";

export interface Open {
  kind: "open";
  run: number;
  epoch: number;
  start: number;
  finish: number;
  cadence: number;
}
export interface Sensor {
  kind: "sensor";
  run: number;
  probe: number;
  zone: number;
  divisor: number;
  min: number;
  max: number;
}
export interface Zero {
  kind: "zero";
  run: number;
  probe: number;
  at: number;
  bias: number;
}
export interface Sample {
  kind: "sample";
  run: number;
  probe: number;
  at: number;
  reading: number | null;
}
export interface Seal {
  kind: "seal";
  run: number;
  finish: number;
  expected: number;
}
export type Record = Open | Sensor | Zero | Sample | Seal;

function exact(payload: Buffer, size: number): void {
  if (payload.length !== size) throw new Error("record has unexpected byte length");
}

export function readRecord(frame: Frame): Record {
  const { kind, payload: p, revision } = frame;
  switch (kind) {
    case "open": {
      exact(p, 18);
      const run = p.readUInt32LE(0);
      const epoch = p.readUInt32LE(4);
      const start = p.readUInt32LE(8);
      const finish = p.readUInt32LE(12);
      const cadence = p.readUInt16LE(16);
      if (!run || !epoch || !cadence || start >= finish || (finish - start) % cadence || (finish - start) / cadence > 10_000) {
        throw new Error("invalid run timing");
      }
      return { kind, run, epoch, start, finish, cadence };
    }
    case "sensor": {
      exact(p, 18);
      const run = p.readUInt32LE(0);
      const probe = p.readUInt16LE(4);
      const zone = p.readUInt16LE(6);
      const divisor = p.readUInt16LE(8);
      const min = p.readInt32LE(10);
      const max = p.readInt32LE(14);
      if (!run || !probe || !zone || !divisor || min >= max) throw new Error("invalid probe declaration");
      return { kind, run, probe, zone, divisor, min, max };
    }
    case "zero": {
      exact(p, 14);
      return { kind, run: p.readUInt32LE(0), probe: p.readUInt16LE(4), at: p.readUInt32LE(6), bias: p.readInt32LE(10) };
    }
    case "sample": {
      exact(p, revision === 1 ? 12 : 15);
      const run = p.readUInt32LE(0);
      const probe = p.readUInt16LE(4);
      const at = p.readUInt32LE(6);
      if (revision === 1) {
        const reading = p.readInt16LE(10);
        return { kind, run, probe, at, reading: reading === -32768 ? null : reading };
      }
      const present = p[10];
      const value = p.readInt32LE(11);
      if (present > 1 || (!present && value !== 0)) throw new Error("invalid sample presence");
      return { kind, run, probe, at, reading: present ? value : null };
    }
    case "seal":
      exact(p, 12);
      return { kind, run: p.readUInt32LE(0), finish: p.readUInt32LE(4), expected: p.readUInt32LE(8) };
  }
}

export function writeRecord(record: Record, sequence: number, revision: Revision = 2): Buffer {
  let p: Buffer;
  switch (record.kind) {
    case "open":
      p = Buffer.alloc(18);
      p.writeUInt32LE(record.epoch, 4);
      p.writeUInt32LE(record.start, 8);
      p.writeUInt32LE(record.finish, 12);
      p.writeUInt16LE(record.cadence, 16);
      break;
    case "sensor":
      p = Buffer.alloc(18);
      p.writeUInt16LE(record.probe, 4);
      p.writeUInt16LE(record.zone, 6);
      p.writeUInt16LE(record.divisor, 8);
      p.writeInt32LE(record.min, 10);
      p.writeInt32LE(record.max, 14);
      break;
    case "zero":
      p = Buffer.alloc(14);
      p.writeUInt16LE(record.probe, 4);
      p.writeUInt32LE(record.at, 6);
      p.writeInt32LE(record.bias, 10);
      break;
    case "sample":
      if (revision === 1) {
        if (record.reading === -32768) throw new RangeError("legacy absence code is reserved");
        p = Buffer.alloc(12);
        p.writeInt16LE(record.reading ?? -32768, 10);
      } else {
        p = Buffer.alloc(15);
        p[10] = record.reading === null ? 0 : 1;
        p.writeInt32LE(record.reading ?? 0, 11);
      }
      p.writeUInt16LE(record.probe, 4);
      p.writeUInt32LE(record.at, 6);
      break;
    case "seal":
      p = Buffer.alloc(12);
      p.writeUInt32LE(record.finish, 4);
      p.writeUInt32LE(record.expected, 8);
      break;
  }
  p.writeUInt32LE(record.run, 0);
  const wire = encode(record.kind, sequence, revision, p);
  readRecord({ kind: record.kind, revision, sequence, length: wire.length, offset: 0, fingerprint: "", payload: p });
  return wire;
}

export function signature(record: Record): string {
  return JSON.stringify(record);
}
