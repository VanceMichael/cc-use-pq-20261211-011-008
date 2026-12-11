import { hash, scan } from "../wire/frames.js";
import { readRecord, type Record } from "../wire/records.js";
import type { Position, Volume } from "../trials/collect.js";
import type { Envelope } from "./package.js";

export interface Citation {
  position: Position;
  record: Record;
  fileFingerprint: string;
  data: string;
}
export interface Missing {
  position: Position;
  reason: "missing-volume" | "volume-changed" | "range" | "frame" | "unreadable";
}
export interface Investigation {
  run: number;
  zone: number;
  at: number;
  covered: boolean;
  citations: Citation[];
  errors: Missing[];
}

function frameAt(bytes: Buffer, position: Position): ReturnType<typeof scan>["frames"][number] | undefined {
  const result = scan(bytes.subarray(position.offset, position.offset + position.length));
  if (result.frames.length !== 1 || result.frames[0].offset || result.faults.length) return undefined;
  return result.frames[0];
}

function asKey(position: Position): string {
  return position.volume + ":" + position.offset + ":" + position.length;
}

function reportIssue(position: Position, reason: Missing["reason"]): Missing {
  return { position, reason };
}

export function examine(volumes: readonly Volume[], envelope: Envelope, zone: number, at: number): Investigation {
  if (!Number.isInteger(zone) || zone < 1 || !Number.isSafeInteger(at) || at < 0) throw new Error("invalid lookup");
  const window = envelope.receipt.report.zones.find(item => item.zone === zone)?.windows
    .find(item => at >= item.from && at < item.to);
  const result: Investigation = { run: envelope.receipt.run, zone, at, covered: !!window, citations: [], errors: [] };
  if (!window) return result;
  const known = new Map(envelope.receipt.sources.map(row => [row.label, row.fingerprint]));
  const locations = new Map(volumes.map(row => [row.label, row.bytes]));
  if (locations.size !== volumes.length) throw new Error("duplicate volume label");
  const digests = new Map<string, string>();
  const visited = new Set<string>();
  for (const ref of window.evidence) {
    const key = asKey(ref);
    if (visited.has(key)) continue;
    visited.add(key);
    const bytes = locations.get(ref.volume);
    if (!bytes) {
      result.errors.push(reportIssue(ref, "missing-volume"));
      continue;
    }
    let fingerprint = digests.get(ref.volume);
    if (!fingerprint) {
      fingerprint = hash(bytes);
      digests.set(ref.volume, fingerprint);
    }
    if (fingerprint !== known.get(ref.volume)) {
      result.errors.push(reportIssue(ref, "volume-changed"));
      continue;
    }
    if (!Number.isSafeInteger(ref.offset + ref.length) || ref.offset < 0 || ref.length < 24 ||
        ref.length > 536 || ref.offset + ref.length > bytes.length) {
      result.errors.push(reportIssue(ref, "range"));
      continue;
    }
    const frame = frameAt(bytes, ref);
    if (!frame || frame.fingerprint !== ref.fingerprint || frame.sequence !== ref.sequence) {
      result.errors.push(reportIssue(ref, "frame"));
      continue;
    }
    try {
      const record = readRecord(frame);
      if (record.run !== envelope.receipt.run) {
        result.errors.push(reportIssue(ref, "frame"));
        continue;
      }
      if (record.kind === "sample" && record.at !== at) continue;
      result.citations.push({
        position: ref, record, fileFingerprint: fingerprint,
        data: bytes.subarray(ref.offset, ref.offset + ref.length).toString("base64"),
      });
    } catch {
      result.errors.push(reportIssue(ref, "unreadable"));
    }
  }
  return result;
}
