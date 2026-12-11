import { createHash } from "node:crypto";

export type Revision = 1 | 2;
export type Kind = "open" | "sensor" | "zero" | "sample" | "seal";
const kinds: readonly Kind[] = ["open", "sensor", "zero", "sample", "seal"];
const mark = Buffer.from([0x9b, 0x53, 0x50, 0x2a]);
const header = 16;
const checksum = 8;
const maxPayload = 512;

export interface Frame {
  revision: Revision;
  kind: Kind;
  sequence: number;
  offset: number;
  length: number;
  payload: Buffer;
  fingerprint: string;
}

export interface Fault {
  start: number;
  end: number;
  code: "prefix" | "header" | "checksum" | "partial" | "budget";
}

export interface Scan {
  frames: Frame[];
  faults: Fault[];
  rejectedCandidates: number;
  scanned: number;
}

function fingerprint(bytes: Buffer): Buffer {
  return createHash("sha256").update(bytes).digest();
}

export function hash(bytes: Buffer): string {
  return fingerprint(bytes).toString("hex");
}

export function encode(kind: Kind, sequence: number, revision: Revision, payload: Buffer): Buffer {
  if (!Number.isInteger(sequence) || sequence < 1 || sequence > 0xffffffff) {
    throw new RangeError("invalid record sequence");
  }
  if (!kinds.includes(kind) || (revision !== 1 && revision !== 2) || payload.length > maxPayload) {
    throw new RangeError("invalid record shape");
  }
  const prefix = Buffer.alloc(header);
  mark.copy(prefix);
  prefix[4] = revision;
  prefix[5] = kinds.indexOf(kind) + 1;
  prefix.writeUInt32LE(sequence, 8);
  prefix.writeUInt16LE(payload.length, 12);
  prefix.writeUInt16LE(payload.length ^ 0xffff, 14);
  const body = Buffer.concat([prefix, payload]);
  return Buffer.concat([body, fingerprint(body).subarray(0, checksum)]);
}

function decodeAt(bytes: Buffer, offset: number):
  | { frame: Frame }
  | { code: "header" | "checksum" | "partial" } {
  if (bytes.length - offset < header) {
    return { code: "partial" };
  }
  const revision = bytes[offset + 4];
  const kind = kinds[bytes[offset + 5] - 1];
  const sequence = bytes.readUInt32LE(offset + 8);
  const size = bytes.readUInt16LE(offset + 12);
  const guard = bytes.readUInt16LE(offset + 14);
  if (
    (revision !== 1 && revision !== 2) || !kind || sequence === 0 || size > maxPayload ||
    (size ^ guard) !== 0xffff || bytes[offset + 6] !== 0 || bytes[offset + 7] !== 0
  ) {
    return { code: "header" };
  }
  const bodyEnd = offset + header + size;
  const end = bodyEnd + checksum;
  if (end > bytes.length) {
    return { code: "partial" };
  }
  const body = bytes.subarray(offset, bodyEnd);
  const digest = fingerprint(body);
  if (!digest.subarray(0, checksum).equals(bytes.subarray(bodyEnd, end))) {
    return { code: "checksum" };
  }
  return {
    frame: {
      revision, kind, sequence, offset, length: end - offset,
      payload: bytes.subarray(offset + header, bodyEnd),
      fingerprint: digest.toString("hex"),
    },
  };
}

export function scan(bytes: Buffer, candidateBudget = 512): Scan {
  if (bytes.length > 8 * 1024 * 1024 || !Number.isInteger(candidateBudget) || candidateBudget < 1) {
    throw new RangeError("archive or scan budget out of range");
  }
  const frames: Frame[] = [];
  const faults: Fault[] = [];
  let offset = 0;
  let rejectedCandidates = 0;
  let pending: Fault | undefined;
  while (offset < bytes.length) {
    const start = bytes.indexOf(mark, offset);
    if (start < 0) {
      faults.push(pending ? { ...pending, end: bytes.length } : { start: offset, end: bytes.length, code: "prefix" });
      offset = bytes.length;
      break;
    }
    if (start > offset && !pending) {
      pending = { start: offset, end: start, code: "prefix" };
    }
    const result = decodeAt(bytes, start);
    if ("frame" in result) {
      if (pending) {
        faults.push({ ...pending, end: start });
        pending = undefined;
      }
      frames.push(result.frame);
      offset = start + result.frame.length;
      continue;
    }
    pending ??= { start, end: start, code: result.code };
    rejectedCandidates++;
    offset = start + 1;
    if (rejectedCandidates >= candidateBudget) {
      faults.push({ start: pending.start, end: offset, code: pending.code });
      faults.push({ start: offset, end: bytes.length, code: "budget" });
      break;
    }
  }
  return { frames, faults, rejectedCandidates, scanned: offset };
}
