import { hash } from "../wire/frames.js";
import { byRun, collect, type Volume } from "../trials/collect.js";
import { reconcile, type Trial } from "../trials/reconcile.js";
import { summarize, type Report } from "../trials/windows.js";

export interface Inspection {
  trial: Trial;
  report: Report;
  sources: { label: string; fingerprint: string }[];
  diagnostics: ReturnType<typeof collect>["volumes"];
}
export interface Envelope {
  format: "span-trial/1";
  receipt: { run: number; report: Report; sources: Inspection["sources"] };
  fingerprint: string;
}

export function inspect(input: readonly Volume[], run: number, budget?: number): Inspection {
  const intake = collect(input, budget);
  const trial = reconcile(run, byRun(intake).get(run) ?? []);
  return {
    trial,
    report: summarize(trial),
    sources: intake.volumes.map(({ label, fingerprint }) => ({ label, fingerprint })),
    diagnostics: intake.volumes,
  };
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => JSON.stringify(key) + ":" + canonical(item)).join(",") + "}";
  }
  return JSON.stringify(value);
}

function jsonHash(value: unknown): string {
  return hash(Buffer.from(canonical(value)));
}

export function issue(input: readonly Volume[], run: number): Envelope {
  const { report, sources } = inspect(input, run);
  if (!report.canIssue) throw new Error("trial has no window suitable for issue");
  const receipt = { run, report, sources };
  if (Buffer.byteLength(JSON.stringify(receipt)) > 4 * 1024 * 1024) {
    throw new Error("trial receipt exceeds capacity");
  }
  return { format: "span-trial/1", receipt, fingerprint: jsonHash(receipt) };
}

export function verify(input: readonly Volume[], envelope: Envelope): { verified: boolean; problem?: string } {
  if (envelope.format !== "span-trial/1" || jsonHash(envelope.receipt) !== envelope.fingerprint) {
    return { verified: false, problem: "receipt integrity does not match" };
  }
  const expected = new Map(envelope.receipt.sources.map(row => [row.label, row.fingerprint]));
  if (input.length !== expected.size) return { verified: false, problem: "volume count does not match" };
  for (const volume of input) {
    if (expected.get(volume.label) !== hash(volume.bytes)) {
      return { verified: false, problem: "source differs: " + volume.label };
    }
  }
  try {
    const actual = issue(input, envelope.receipt.run);
    return actual.fingerprint === envelope.fingerprint
      ? { verified: true }
      : { verified: false, problem: "replayed result differs" };
  } catch (error) {
    return { verified: false, problem: (error as Error).message };
  }
}
