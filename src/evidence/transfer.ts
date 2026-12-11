import { hash } from "../wire/frames.js";
import type { Volume } from "../trials/collect.js";
import type { Envelope } from "./package.js";
import { issue } from "./package.js";

export interface Transfer {
  protocol: "span-transfer/1";
  envelope: Envelope;
  files: { label: string; sha: string; data: string }[];
}
export interface MaterialView {
  present: string[];
  unavailable: string[];
  damaged: string[];
  verified: boolean;
  reason?: string;
}

function exact(label: unknown, content: unknown, sha: unknown): Buffer {
  if (typeof label !== "string" || !/^[A-Za-z][A-Za-z0-9_.-]{0,39}$/.test(label) ||
      typeof sha !== "string" || !/^[0-9a-f]{64}$/.test(sha) ||
      typeof content !== "string" || content.length > 11_184_812 ||
      content.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(content)) {
    throw new Error("invalid packed volume");
  }
  const bytes = Buffer.from(content, "base64");
  if (bytes.toString("base64") !== content || hash(bytes) !== sha) throw new Error("packed volume digest differs");
  return bytes;
}

export function pack(volumes: readonly Volume[], run: number, cap: number): Transfer {
  if (!Number.isSafeInteger(cap) || cap < 256 || cap > 40 * 1024 * 1024) throw new Error("invalid transport capacity");
  const envelope = issue(volumes, run);
  const byLabel = new Map(volumes.map(row => [row.label, row.bytes]));
  const files = envelope.receipt.sources.map(row => ({
    label: row.label, sha: row.fingerprint, data: byLabel.get(row.label)!.toString("base64"),
  }));
  const transfer = { protocol: "span-transfer/1", envelope, files } as const;
  if (Buffer.byteLength(JSON.stringify(transfer)) > cap) throw new Error("transfer exceeds byte capacity");
  return transfer;
}

export function open(transfer: Transfer): MaterialView {
  const result: MaterialView = { present: [], unavailable: [], damaged: [], verified: false };
  if (transfer.protocol !== "span-transfer/1" || transfer.files.length > 32) {
    return { ...result, reason: "wrong transfer format or count" };
  }
  if (!Array.isArray(transfer.envelope.receipt.sources) || transfer.envelope.receipt.sources.length > 32) {
    return { ...result, reason: "invalid transfer source list" };
  }
  const expected = new Map(transfer.envelope.receipt.sources.map(row => [row.label, row.fingerprint]));
  const found = new Set<string>();
  const volumes: Volume[] = [];
  let bytes = 0;
  for (const file of transfer.files) {
    if (!file || !expected.has(file.label) || expected.get(file.label) !== file.sha || found.has(file.label)) {
      return { ...result, reason: "transfer directory does not match receipt" };
    }
    found.add(file.label);
    try {
      const original = exact(file.label, file.data, file.sha);
      bytes += original.length;
      if (bytes > 24 * 1024 * 1024) return { ...result, reason: "original material exceeds capacity" };
      volumes.push({ label: file.label, bytes: original });
      result.present.push(file.label);
    } catch {
      result.damaged.push(file.label);
    }
  }
  result.unavailable = [...expected.keys()].filter(label => !found.has(label));
  if (result.damaged.length || result.unavailable.length) return { ...result, reason: "incomplete material" };
  try {
    const actual = issue(volumes, transfer.envelope.receipt.run);
    if (actual.fingerprint !== transfer.envelope.fingerprint ||
        JSON.stringify(actual.receipt) !== JSON.stringify(transfer.envelope.receipt)) {
      return { ...result, reason: "receipt differs after replay" };
    }
    return { ...result, verified: true };
  } catch (error) {
    return { ...result, reason: (error as Error).message };
  }
}
