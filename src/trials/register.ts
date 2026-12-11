import type { Volume } from "./collect.js";
import { hash } from "../wire/frames.js";

const labelPattern = /^[A-Za-z][A-Za-z0-9_.-]{0,39}$/;
const digestPattern = /^[a-f0-9]{64}$/;

export interface CatalogEntry {
  label: string;
  size: number;
  digest: string;
  recordedAt: number;
}
export interface Catalog {
  format: "span-register/1";
  station: string;
  revision: number;
  entries: CatalogEntry[];
}
export interface Triage {
  eligible: Volume[];
  problem: { label: string; reason: "not-listed" | "missing" | "size" | "digest"; recordedAt?: number }[];
  future: string[];
}
export interface CatalogChange {
  label: string;
  state: "new" | "withdrawn" | "replaced" | "moved";
  previously: CatalogEntry | null;
  current: CatalogEntry | null;
}

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

export function parseCatalog(value: unknown): Catalog {
  if (!value || typeof value !== "object") throw new Error("invalid register");
  const input = value as Partial<Catalog>;
  if (input.format !== "span-register/1" || typeof input.station !== "string" ||
      !labelPattern.test(input.station) || !integer(input.revision, 1, 0xffffffff) ||
      !Array.isArray(input.entries) || input.entries.length > 32) {
    throw new Error("invalid register header");
  }
  const labels = new Set<string>();
  const entries = input.entries.map(row => {
    if (!row || typeof row.label !== "string" || !labelPattern.test(row.label) || labels.has(row.label) ||
        !integer(row.size, 1, 8 * 1024 * 1024) || typeof row.digest !== "string" || !digestPattern.test(row.digest) ||
        !integer(row.recordedAt, 0, Number.MAX_SAFE_INTEGER)) {
      throw new Error("invalid or repeated register entry");
    }
    labels.add(row.label);
    return { label: row.label, size: row.size, digest: row.digest, recordedAt: row.recordedAt };
  });
  return { format: input.format, station: input.station, revision: input.revision, entries };
}

export function capture(station: string, revision: number, timestamp: number, files: readonly Volume[]): Catalog {
  return parseCatalog({
    format: "span-register/1", station, revision,
    entries: files.map(file => ({
      label: file.label, size: file.bytes.length, digest: hash(file.bytes), recordedAt: timestamp,
    })).sort((a, b) => a.label.localeCompare(b.label)),
  });
}

export function triage(catalog: Catalog, files: readonly Volume[], cutoff: number): Triage {
  if (!integer(cutoff, 0, Number.MAX_SAFE_INTEGER)) throw new Error("invalid register cutoff");
  const result: Triage = { eligible: [], problem: [], future: [] };
  const provided = new Map(files.map(volume => [volume.label, volume]));
  if (provided.size !== files.length) throw new Error("duplicate incoming volume");
  const directory = new Map(catalog.entries.map(item => [item.label, item]));
  for (const row of catalog.entries) {
    if (row.recordedAt > cutoff) {
      result.future.push(row.label);
      continue;
    }
    const file = provided.get(row.label);
    let reason: Triage["problem"][number]["reason"] | undefined;
    if (!file) reason = "missing";
    else if (file.bytes.length !== row.size) reason = "size";
    else if (hash(file.bytes) !== row.digest) reason = "digest";
    else result.eligible.push({ ...file, expected: row.digest });
    if (reason) result.problem.push({ label: row.label, reason, recordedAt: row.recordedAt });
  }
  for (const file of files) {
    if (!directory.has(file.label)) result.problem.push({ label: file.label, reason: "not-listed" });
  }
  result.problem.sort((a, b) => a.label.localeCompare(b.label));
  return result;
}

export function compareCatalog(previous: Catalog, current: Catalog): CatalogChange[] {
  if (previous.station !== current.station || previous.revision >= current.revision) {
    throw new Error("registers must be consecutive observations of a station");
  }
  const first = new Map(previous.entries.map(row => [row.label, row]));
  const second = new Map(current.entries.map(row => [row.label, row]));
  const labels = [...new Set([...first.keys(), ...second.keys()])].sort();
  return labels.flatMap(label => {
    const oldRow = first.get(label) ?? null;
    const newRow = second.get(label) ?? null;
    let state: CatalogChange["state"];
    if (!oldRow) state = "new";
    else if (!newRow) state = "withdrawn";
    else if (oldRow.digest !== newRow.digest || oldRow.size !== newRow.size) state = "replaced";
    else if (oldRow.recordedAt !== newRow.recordedAt) state = "moved";
    else return [];
    return [{ label, state, previously: oldRow, current: newRow }];
  });
}
