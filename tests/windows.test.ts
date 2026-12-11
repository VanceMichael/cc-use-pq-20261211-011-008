import type { Record } from "../src/wire/records.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { inspect, issue, verify } from "../src/evidence/package.js";
import { compare } from "../src/trials/compare.js";
import { exportCells } from "../src/trials/export.js";
import { examine } from "../src/evidence/examine.js";
import { run, plan, records, volume } from "./sample.js";

test("complete files produce a continuous window in each zone and reopen independently", () => {
  const rows = records();
  const input = [volume("West", rows.slice(8)), volume("East", rows.slice(0, 8))];
  const inspected = inspect(input, run);
  assert.deepEqual(inspected.report.zones.map(zone => [zone.zone, zone.windows[0].from, zone.windows[0].to]), [
    [5, 10, 22], [6, 10, 22],
  ]);
  assert.equal(inspected.report.zones[0].windows[0].minimum, -.5);
  assert.equal(inspected.report.zones[0].windows[0].maximum, 10);
  assert.equal(inspected.report.zones[0].windows[0].checked, 6);
  assert.equal(inspected.report.zones[1].windows[0].checked, 3);
  assert.deepEqual(verify([...input].reverse(), issue(input, run)), { verified: true });
});

test("absent sample splits only its zone and preserves other zone readings", () => {
  const rows = records().map(row =>
    row.kind === "sample" && row.probe === 1 && row.at === 14 ? { ...row, reading: null } : row);
  const result = inspect([volume("Roll", rows)], run);
  const both = result.report.zones;
  assert.deepEqual(both[0].windows.map(w => [w.from, w.to]), [[10, 14], [18, 22]]);
  assert.deepEqual(both[0].interruption, { absent: 1 });
  assert.equal(both[1].windows[0].to, 22);
  assert.equal(result.trial.cells.find(cell => cell.probe === 1 && cell.at === 14)?.value, null);
  assert.equal(result.report.canIssue, true);
});

test("sample conflict and out-of-range readings exclude only their relevant grids", () => {
  const rows = records().filter(row => !(row.kind === "sample" && row.probe === 3 && row.at === 18));
  rows.push({ kind: "sample", run, probe: 1, at: 10, reading: 5 });
  rows.push({ kind: "sample", run, probe: 3, at: 18, reading: 301 });
  const { report, trial } = inspect([volume("Roll", rows)], run);
  assert.deepEqual(report.zones[0].interruption, { conflict: 1 });
  assert.deepEqual(report.zones[1].interruption, { outside: 1 });
  assert.equal(trial.cells.find(row => row.probe === 1 && row.at === 10)?.refs.length, 3);
  assert.equal(report.zones[0].windows[0].from, 14);
  assert.equal(report.zones[1].windows[0].to, 18);
});

test("a contradictory zero affects cells only after its effective time", () => {
  const rows = records();
  rows.push({ kind: "zero", run, probe: 1, at: 14, bias: 8 });
  rows.push({ kind: "zero", run, probe: 1, at: 14, bias: 11 });
  rows.push({ kind: "zero", run, probe: 1, at: 18, bias: 15 });
  const { report, trial } = inspect([volume("Roll", rows)], run);
  assert.deepEqual(report.zones[0].interruption, { unzeroed: 1 });
  const cells = trial.cells.filter(row => row.probe === 1);
  assert.deepEqual(cells.map(row => row.value), [-.5, null, 3]);
  assert.equal(cells[1].refs.length, 4);
  assert.equal(cells[2].refs.length, 3);
});

test("seal, scope and range inconsistencies prevent issue", () => {
  const rows: Record[] = records().filter(row => row.kind !== "seal");
  rows.push({ kind: "sample", run, probe: 1, at: 13, reading: 10 });
  rows.push({ kind: "sample", run, probe: 30, at: 14, reading: 10 });
  rows.push({ kind: "seal", run, finish: 23, expected: 21 });
  const input = [volume("Roll", rows)];
  const result = inspect(input, run);
  assert.deepEqual(result.report.problems, [
    "off-grid reading 1/13", "undeclared probe 30", "seal time does not match plan", "seal cell count does not match plan",
  ]);
  assert.throws(() => issue(input, run), /no window/);
});

test("difference between signed views captures the gap introduced on one zone", () => {
  const rows = records();
  const first = issue([volume("Roll", rows)], run);
  const second = issue([volume("Roll", rows.filter(row =>
    !(row.kind === "sample" && row.probe === 1 && row.at === 14)))], run);
  const changes = compare(first, second);
  assert.deepEqual(changes.map(item => [item.zone, item.from, item.to, item.action]), [
    [5, 10, 14, "changed"], [5, 14, 18, "lost"], [5, 18, 22, "changed"], [6, 10, 22, "retained"],
  ]);
  assert.throws(() => compare(first, { ...first, receipt: { ...first.receipt, run: 2 } }), /different runs/);
});

test("CSV keeps out-of-window rows out of confirmed export and tracks why", () => {
  const rows = records().filter(row => !(row.kind === "sample" && row.probe === 1 && row.at === 14));
  const { report, trial } = inspect([volume("Roll", rows)], run);
  const exportResult = exportCells(trial, report, { from: 10, to: 22, zones: [5], confirmedOnly: true, byteLimit: 200 });
  assert.equal(exportResult.rowCount, 4);
  assert.deepEqual(exportResult.omitted, [
    { zone: 5, state: "missing", count: 1 }, { zone: 5, state: "zone-incomplete", count: 1 },
  ]);
  assert.match(exportResult.csv, /19,5,1,10,ok,-0.5/);
  assert.doesNotMatch(exportResult.csv, /,14,/);
  assert.throws(() => exportCells(trial, report, { from: 10, to: 22, zones: [5], confirmedOnly: true, byteLimit: 35 }), /byte limit/);
});

test("reference lookup locates raw valid zero and reports changed volumes", () => {
  const input = [volume("Archive", records())];
  const receipt = issue(input, run);
  const result = examine(input, receipt, 5, 10);
  assert.equal(result.covered, true);
  assert.deepEqual(result.errors, []);
  const sample = result.citations.find(x => x.record.kind === "sample" && x.record.probe === 1);
  assert.ok(sample);
  assert.equal(sample.record.kind === "sample" && sample.record.reading, 0);
  assert.equal(Buffer.from(sample.data, "base64").length, sample.position.length);
  assert.equal(examine(input, receipt, 5, plan.finish).covered, false);
  assert.ok(examine([], receipt, 5, 10).errors.every(error => error.reason === "missing-volume"));
  const changed = [{ label: "Archive", bytes: Buffer.concat([input[0].bytes, Buffer.from([19])]) }];
  assert.ok(examine(changed, receipt, 5, 10).errors.every(error => error.reason === "volume-changed"));
});
