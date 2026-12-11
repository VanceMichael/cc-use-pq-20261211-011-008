import { test } from "node:test";
import assert from "node:assert/strict";
import { inspect, issue, verify } from "../src/evidence/package.js";
import { compare } from "../src/trials/compare.js";
import { collect } from "../src/trials/collect.js";
import { exportCells } from "../src/trials/export.js";
import { capture, triage } from "../src/trials/register.js";
import { scan } from "../src/wire/frames.js";
import { writeRecord, type Record } from "../src/wire/records.js";
import { run, records, volume } from "./sample.js";

test("another complete volume cannot override the calibration in the signed set", () => {
  const source = volume("Original", records());
  const supplementary = volume("Supplement", [
    { kind: "zero", run, probe: 1, at: 14, bias: 15 },
  ]);
  const previous = issue([source], run);
  const current = issue([source, supplementary], run);
  assert.equal(previous.receipt.report.zones[0].windows[0].checked, 6);
  assert.equal(current.receipt.report.zones[0].windows[0].checked, 6);
  assert.equal(previous.receipt.report.zones[0].windows[0].maximum, current.receipt.report.zones[0].windows[0].maximum);
  assert.notEqual(previous.fingerprint, current.fingerprint);
  assert.equal(verify([source, supplementary], previous).problem, "volume count does not match");
  assert.deepEqual(verify([source], previous), { verified: true });
});

test("a long broken region consumes candidate work independently of intact frame count", () => {
  const eligible = Buffer.concat(records().map((item, index) => writeRecord(item, index + 1)));
  const malformed = writeRecord(records()[0], 1);
  malformed[5] = 255;
  const input = Buffer.concat([Buffer.alloc(256 * 1024, 7), ...Array.from({ length: 50 }, () => malformed), eligible]);
  const stopped = scan(input, 40);
  assert.equal(stopped.rejectedCandidates, 40);
  assert.equal(stopped.frames.length, 0);
  assert.equal(stopped.faults[0].start, 0);
  assert.equal(stopped.faults.at(-1)?.end, input.length);
  const scanned = scan(input, 80);
  assert.equal(scanned.rejectedCandidates, 50);
  assert.equal(scanned.frames.length, records().length);
  const received = collect([{ label: "Restored", bytes: input }], 80);
  assert.equal(received.records[0].position.offset, 256 * 1024 + 50 * malformed.length);
  assert.equal(issue([{ label: "Restored", bytes: input }], run).receipt.report.canIssue, true);
});

test("conflicting plans block a neighboring run without leaking into an unrelated sealed run", () => {
  const conflicting: Record = { kind: "open", run, epoch: 19, start: 8, finish: 22, cadence: 2 };
  const first = volume("Original", records());
  const second = volume("Conflict", [conflicting]);
  const other = volume("Neighbor", records().map(row => ({ ...row, run: 22 })));
  const source = [first, second, other];
  assert.deepEqual(inspect(source, run).report.problems, ["contradictory run plans"]);
  assert.equal(inspect(source, 22).report.canIssue, true);
  assert.equal(issue(source, 22).receipt.report.run, 22);
});

test("late compatible parts add a new segment while prior sealed interval remains verifiable", () => {
  const rows = records();
  const early = volume("Early", rows.filter(row => !(row.kind === "sample" && row.probe === 1 && row.at === 14)));
  const late = volume("Late", [{ kind: "sample", run, probe: 1, at: 14, reading: 35 }]);
  const initial = capture("Field", 1, 15, [early]);
  const original = issue(triage(initial, [early], 15).eligible, run);
  const final = issue([early, late], run);
  assert.deepEqual(compare(original, final).filter(row => row.action === "new").map(row => [row.zone, row.from, row.to]), [
    [5, 14, 18],
  ]);
  assert.equal(verify([early], original).verified, true);
  assert.equal(verify([early, late], final).verified, true);
  const results = inspect([early], run);
  const exported = exportCells(results.trial, results.report, { from: 14, to: 18, zones: [5], confirmedOnly: false, byteLimit: 100 });
  assert.equal(exported.rowCount, 2);
  assert.match(exported.csv, /19,5,1,14,missing,/);
});

test("a missing probe and a reported zero stay distinct in an operations export", () => {
  const rows = records().filter(item => !(item.kind === "sample" && item.probe === 2 && item.at === 10));
  const { trial, report } = inspect([volume("Source", rows)], run);
  const all = exportCells(trial, report, { from: 10, to: 14, zones: [5], confirmedOnly: false, byteLimit: 256 });
  assert.equal(all.rowCount, 2);
  assert.match(all.csv, /19,5,1,10,ok,-0.5/);
  assert.match(all.csv, /19,5,2,10,missing,/);
  const usable = exportCells(trial, report, { from: 10, to: 14, zones: [5], confirmedOnly: true, byteLimit: 256 });
  assert.equal(usable.rowCount, 0);
  assert.deepEqual(usable.omitted.map(row => row.state).sort(), ["missing", "zone-incomplete"]);
});
