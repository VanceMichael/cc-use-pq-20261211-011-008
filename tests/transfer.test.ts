import { test } from "node:test";
import assert from "node:assert/strict";
import { inspect, issue, verify } from "../src/evidence/package.js";
import { open, pack } from "../src/evidence/transfer.js";
import { capture, compareCatalog, parseCatalog, triage } from "../src/trials/register.js";
import { quality } from "../src/trials/quality.js";
import { overlap } from "../src/trials/overlap.js";
import { convert } from "../src/wire/describe.js";
import { scan } from "../src/wire/frames.js";
import { readRecord, writeRecord } from "../src/wire/records.js";
import { plan, records, run, volume } from "./sample.js";

test("station register selection holds late and mismatched material before reading trials", () => {
  const rows = records();
  const west = volume("West", rows.slice(0, 10));
  const east = volume("East", rows.slice(10));
  const third = volume("Temporary", rows.slice(0, 1));
  const first = capture("River", 1, 8, [west]);
  const extended = parseCatalog({
    ...first,
    revision: 2,
    entries: [...first.entries, ...capture("River", 2, 18, [east]).entries],
  });
  const early = triage(extended, [west, east, third], 17);
  assert.deepEqual(early.eligible.map(x => x.label), ["West"]);
  assert.deepEqual(early.future, ["East"]);
  assert.deepEqual(early.problem, [{ label: "Temporary", reason: "not-listed" }]);
  assert.equal(inspect(early.eligible, run).report.canIssue, false);
  const late = triage(extended, [west, east], 18);
  assert.equal(late.problem.length, 0);
  assert.equal(inspect(late.eligible, run).report.canIssue, true);
  const changed = Buffer.from(east.bytes);
  changed[4] ^= 1;
  const blocked = triage(extended, [west, { ...east, bytes: changed }], 18);
  assert.deepEqual(blocked.problem, [{ label: "East", reason: "digest", recordedAt: 18 }]);
  assert.deepEqual(blocked.eligible.map(x => x.label), ["West"]);
});

test("register distinguishes replacement from an updated arrival time", () => {
  const rows = records();
  const east = volume("East", rows.slice(0, 5));
  const west = volume("West", rows.slice(5, 12));
  const north = volume("North", rows.slice(13));
  const before = capture("River", 8, 18, [east, west]);
  const after = capture("River", 9, 21, [east, volume("West", rows.slice(5, 13)), north]);
  assert.deepEqual(compareCatalog(before, after).map(x => [x.label, x.state]), [
    ["East", "moved"], ["North", "new"], ["West", "replaced"],
  ]);
  assert.throws(() => compareCatalog(after, before), /registers/);
  const withdrawn = capture("River", 10, 21, [west]);
  assert.equal(compareCatalog(after, withdrawn).filter(row => row.state === "withdrawn").length, 2);
  assert.throws(() => parseCatalog({ ...before, entries: [...before.entries, before.entries[0]] }), /repeated/);
});

test("quality counts missing slots and longest gaps per instrument and per zone", () => {
  const rows = records().filter(row => !(row.kind === "sample" &&
    (row.probe === 1 && row.at >= 14 || row.probe === 2 && row.at === 14)));
  const { trial, report } = inspect([volume("East", rows)], run);
  const result = quality(trial, report);
  assert.deepEqual(result.probes[0], {
    probe: 1, zone: 5, seen: 3, valid: 1, minimum: -.5,
    maximum: -.5, missing: 2, longestInterrupted: { from: 14, to: 22 },
  });
  assert.equal(result.probes[1].longestInterrupted?.to, 18);
  assert.deepEqual(result.zones, [
    { zone: 5, expected: 3, confirmed: 1, interiorGaps: [], longestConfirmed: [10, 14] },
    { zone: 6, expected: 3, confirmed: 3, interiorGaps: [], longestConfirmed: [10, 22] },
  ]);
  assert.deepEqual(result.warnings, ["incomplete time coverage for zone 5"]);
});

test("partial zone comparison rejects unmapped sample grids and separates missing evidence from disagreement", () => {
  const reference = inspect([volume("Reference", records())], run);
  const altered = records().map(row =>
    row.kind === "sample" && row.probe === 1 && row.at === 14 ? { ...row, reading: 245 } :
    row.kind === "sample" && row.probe === 2 && row.at === 18 ? { ...row, reading: null } : row,
  );
  const observed = inspect([volume("Observed", altered)], run);
  const request = { from: 10, to: 22, tolerance: 2, pairs: [{ reference: 1, observed: 1 }] };
  const result = overlap(reference.trial, observed.trial, reference.report.zones[0], observed.report.zones[0], request);
  assert.deepEqual(result.intervals.map(row => row.state), ["confirmed", "disagreement", "insufficient"]);
  assert.deepEqual(result.contiguous, [[10, 14]]);
  assert.equal(result.intervals[1].spreads[0].difference, 21);
  assert.throws(() => overlap(reference.trial, observed.trial, reference.report.zones[0],
    observed.report.zones[0], { ...request, pairs: [{ reference: 1, observed: 3 }] }), /mapping/);
  assert.throws(() => overlap(reference.trial, { ...observed.trial, plan: { ...plan, cadence: 5 } },
    reference.report.zones[0], observed.report.zones[0], request), /incompatible/);
});

test("transport can be reopened as bytes without source machine paths", () => {
  const rows = records();
  const sources = [volume("Head", rows.slice(0, 8)), volume("Tail", rows.slice(8))];
  const generated = pack(sources, run, 32 * 1024);
  assert.deepEqual(generated.files.map(x => x.label), ["Head", "Tail"]);
  const received = JSON.parse(JSON.stringify(generated));
  assert.deepEqual(open(received), { present: ["Head", "Tail"], unavailable: [], damaged: [], verified: true });
  assert.throws(() => pack(sources, run, 256), /capacity/);
  assert.equal(generated.envelope.receipt.run, run);
});

test("transport distinguishes a missing volume from a volume changed in transit", () => {
  const rows = records();
  const transfer = pack([volume("Head", rows.slice(0, 8)), volume("Tail", rows.slice(8))], run, 32 * 1024);
  const absent = open({ ...transfer, files: transfer.files.slice(1) });
  assert.deepEqual(absent.unavailable, ["Head"]);
  assert.equal(absent.damaged.length, 0);
  const changed = open({ ...transfer, files: [{ ...transfer.files[0], data: "AA==" }, transfer.files[1]] });
  assert.deepEqual(changed.damaged, ["Head"]);
  assert.equal(changed.unavailable.length, 0);
  const repeated = open({ ...transfer, files: [transfer.files[0], transfer.files[0]] });
  assert.match(repeated.reason ?? "", /directory/);
  assert.equal(repeated.verified, false);
});

test("receipt tampering is distinguished from a clean but different source", () => {
  const main = volume("First", records());
  const receipt = issue([main], run);
  const changedReceipt = structuredClone(receipt);
  changedReceipt.receipt.report.zones[0].windows[0].checked = 1;
  assert.deepEqual(verify([main], changedReceipt), { verified: false, problem: "receipt integrity does not match" });
  const cleanButDifferent = volume("First", records().slice(0, -1));
  assert.deepEqual(verify([cleanButDifferent], receipt), { verified: false, problem: "source differs: First" });
  assert.equal(verify([], receipt).problem, "volume count does not match");
});

test("downgrade fails atomically when a measured value is outside legacy representation", () => {
  const base = { kind: "sample", run, probe: 1, at: 10 } as const;
  const values = [
    writeRecord({ ...base, reading: 0 }, 1),
    writeRecord({ ...base, at: 14, reading: -32768 }, 2),
    writeRecord({ ...base, at: 18, reading: null }, 3),
  ];
  const source = Buffer.concat(values);
  const rejected = convert(source, 1, 3);
  assert.deepEqual(rejected.losses, [{ sequence: 2, reason: "reading cannot be represented in legacy format" }]);
  assert.equal(rejected.transformed.length, 0);
  assert.equal(rejected.count, 2);
  const legacy = convert(Buffer.concat([values[0], values[2]]), 1, 3);
  assert.equal(legacy.count, 2);
  assert.deepEqual(scan(legacy.transformed).frames.map(row => readRecord(row)), [
    { ...base, reading: 0 },
    { ...base, at: 18, reading: null },
  ]);
  assert.throws(() => convert(Buffer.concat([values[2], values[0]]), 1, 3), /non-increasing/);
  assert.throws(() => convert(source.subarray(0, -1), 1, 3), /unreadable/);
});
