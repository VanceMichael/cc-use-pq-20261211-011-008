import { hash, scan, type Fault } from "../wire/frames.js";
import { readRecord, type Record } from "../wire/records.js";

export interface Volume {
  label: string;
  bytes: Buffer;
  expected?: string;
}
export interface Position {
  volume: string;
  sequence: number;
  offset: number;
  length: number;
  fingerprint: string;
}
export interface Occurrence<T extends Record = Record> {
  record: T;
  position: Position;
}
export interface VolumeReport {
  label: string;
  fingerprint: string;
  bytes: number;
  decoded: number;
  rejectedCandidates: number;
  faults: Fault[];
}
export interface IntakeIssue {
  volume: string;
  offset: number;
  code: "fingerprint" | "semantic" | "sequence";
  detail: string;
}
export interface Intake {
  volumes: VolumeReport[];
  records: Occurrence[];
  issues: IntakeIssue[];
}

function requireLabel(label: string): void {
  if (!/^[A-Za-z][A-Za-z0-9_.-]{0,39}$/.test(label)) {
    throw new Error("invalid volume label");
  }
}

export function collect(input: readonly Volume[], candidateBudget?: number): Intake {
  if (input.length > 32) throw new Error("too many volumes");
  const seen = new Set<string>();
  const volumes: VolumeReport[] = [];
  const records: Occurrence[] = [];
  const issues: IntakeIssue[] = [];
  let bytes = 0;
  for (const volume of input) {
    requireLabel(volume.label);
    if (seen.has(volume.label)) throw new Error("duplicate volume label");
    seen.add(volume.label);
    bytes += volume.bytes.length;
    if (bytes > 24 * 1024 * 1024) throw new Error("input set exceeds byte limit");
    const fingerprint = hash(volume.bytes);
    const state: VolumeReport = {
      label: volume.label, fingerprint, bytes: volume.bytes.length,
      decoded: 0, rejectedCandidates: 0, faults: [],
    };
    volumes.push(state);
    if (volume.expected !== undefined && fingerprint !== volume.expected) {
      issues.push({ volume: volume.label, offset: 0, code: "fingerprint", detail: "declared volume digest differs" });
      continue;
    }
    const result = scan(volume.bytes, candidateBudget);
    state.faults = result.faults;
    state.rejectedCandidates = result.rejectedCandidates;
    const accepted = new Map<number, Occurrence>();
    const collisions = new Set<number>();
    for (const frame of result.frames) {
      const position: Position = {
        volume: volume.label, sequence: frame.sequence, offset: frame.offset,
        length: frame.length, fingerprint: frame.fingerprint,
      };
      try {
        const record = readRecord(frame);
        const prior = accepted.get(frame.sequence);
        if (!prior) {
          accepted.set(frame.sequence, { record, position });
        } else if (prior.position.fingerprint !== frame.fingerprint) {
          collisions.add(frame.sequence);
          issues.push({ volume: volume.label, offset: frame.offset, code: "sequence", detail: String(frame.sequence) });
        }
      } catch (error) {
        issues.push({ volume: volume.label, offset: frame.offset, code: "semantic", detail: (error as Error).message });
      }
    }
    for (const [sequence, record] of accepted) {
      if (collisions.has(sequence)) continue;
      records.push(record);
      state.decoded++;
    }
  }
  volumes.sort((a, b) => a.label.localeCompare(b.label));
  records.sort((a, b) => a.position.volume.localeCompare(b.position.volume) || a.position.offset - b.position.offset);
  issues.sort((a, b) => a.volume.localeCompare(b.volume) || a.offset - b.offset);
  return { volumes, records, issues };
}

export function byRun(input: Intake): Map<number, Occurrence[]> {
  const groups = new Map<number, Occurrence[]>();
  for (const item of input.records) {
    const current = groups.get(item.record.run);
    if (current) current.push(item);
    else groups.set(item.record.run, [item]);
  }
  return groups;
}
