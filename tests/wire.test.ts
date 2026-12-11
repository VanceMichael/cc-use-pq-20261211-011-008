import { test } from "node:test";
import assert from "node:assert/strict";
import { encode, hash, scan } from "../src/wire/frames.js";
import { readRecord, writeRecord } from "../src/wire/records.js";
import { collect } from "../src/trials/collect.js";
import { records, run, volume } from "./sample.js";

test("scanner skips malformed payload and resumes at the next intact frame", () => {
  const [first, second, third] = records();
  const a = writeRecord(first, 1);
  const bad = writeRecord(second, 2);
  bad[24] ^= 1;
  const c = writeRecord(third, 3);
  const result = scan(Buffer.concat([a, bad, c]));
  assert.deepEqual(result.frames.map(frame => frame.sequence), [1, 3]);
  assert.deepEqual(result.faults, [{ start: a.length, end: a.length + bad.length, code: "checksum" }]);
  assert.equal(result.rejectedCandidates, 1);
  assert.equal(result.scanned, a.length + bad.length + c.length);
});

test("large or truncated lengths in candidates are checked before access", () => {
  const first = writeRecord(records()[0], 1);
  const truncated = first.subarray(0, 18);
  const malformed = Buffer.from(first);
  malformed.writeUInt16LE(65535, 12);
  const output = scan(Buffer.concat([malformed, truncated]));
  assert.deepEqual(output.frames, []);
  assert.equal(output.faults[0].start, 0);
  assert.equal(output.faults[0].end, malformed.length + truncated.length);
});

test("bad candidate budget does not execute unbounded recovery", () => {
  const bad = writeRecord(records()[0], 1);
  bad[4] = 17;
  const good = writeRecord(records()[1], 2);
  const input = Buffer.concat([bad, bad, bad, good]);
  const stopped = scan(input, 2);
  assert.equal(stopped.frames.length, 0);
  assert.equal(stopped.rejectedCandidates, 2);
  assert.equal(stopped.faults.at(-1)?.code, "budget");
  assert.equal(scan(input, 4).frames[0].sequence, 2);
  assert.throws(() => scan(input, 0), /budget/);
});

test("legacy absence encoding and new measured sentinel decode differently", () => {
  const base = { kind: "sample", run, probe: 2, at: 10 } as const;
  const absent = writeRecord({ ...base, reading: null }, 1, 1);
  const measured = writeRecord({ ...base, reading: -32768 }, 2, 2);
  const [a, b] = scan(Buffer.concat([absent, measured])).frames;
  assert.deepEqual(readRecord(a), { ...base, reading: null });
  assert.deepEqual(readRecord(b), { ...base, reading: -32768 });
  assert.throws(() => writeRecord({ ...base, reading: -32768 }, 1, 1), /reserved/);
});

test("repeated physical sequence removes conflicting claims but retains neighbors", () => {
  const [first, second, third] = records();
  const a = writeRecord(first, 1);
  const b = writeRecord(second, 2);
  const conflict = writeRecord(third, 2);
  const c = writeRecord(third, 3);
  const clean = collect([{ label: "Copy", bytes: Buffer.concat([a, b, b, c]) }]);
  assert.equal(clean.records.length, 3);
  const invalid = collect([{ label: "Collision", bytes: Buffer.concat([a, b, conflict, c]) }]);
  assert.deepEqual(invalid.records.map(row => row.position.sequence), [1, 3]);
  assert.equal(invalid.issues[0].code, "sequence");
});

test("a well-formed frame can still be a semantically invalid record", () => {
  const invalid = encode("open", 1, 2, Buffer.alloc(18));
  const recordsFound = collect([{ label: "Wrong", bytes: invalid }]);
  assert.equal(recordsFound.issues[0].code, "semantic");
  assert.equal(recordsFound.records.length, 0);
  assert.deepEqual(recordsFound.volumes[0].faults, []);
});

test("intake respects declared volume digests and retains compatible companions", () => {
  const entry = volume("Copy", records());
  const suspect = { ...entry, label: "Bad", expected: "0".repeat(64) };
  const known = { ...entry, expected: hash(entry.bytes) };
  const result = collect([suspect, known]);
  assert.equal(result.issues[0].code, "fingerprint");
  assert.equal(result.records.every(row => row.position.volume === "Copy"), true);
  assert.equal(result.volumes[0].decoded, 0);
  assert.throws(() => collect([known, known]), /duplicate/);
});
