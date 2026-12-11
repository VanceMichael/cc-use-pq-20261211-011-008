import { test } from "node:test";
import assert from "node:assert/strict";
import { hash, scan } from "../src/wire/frames.js";
import { writeRecord } from "../src/wire/records.js";
import { issue, verify } from "../src/evidence/package.js";
import {
  MAX_STAGE_BYTES, STAGING_PROTOCOL, acceptChunk, currentReport, diagnoseSession,
  parseManifest, planStaging, rebuildSession, stageProgress, startSession,
} from "../src/evidence/staging.js";
import { records, run, volume } from "./sample.js";

/** 用小于整片、但能容纳单帧的容量，迫使规划器把帧切成多个数据分片。 */
function multiChunk(rows = records()) {
  const source = volume("Tape", rows);
  const plan = planStaging([source], run, 700);
  assert.ok(plan.chunks.length >= 3, "test setup needs several chunks");
  return { source, plan };
}

function fullPlan(rows = records()) {
  const source = volume("Tape", rows);
  return { source, plan: planStaging([source], run, MAX_STAGE_BYTES) };
}

test("staging plan splits frames into chunks each within the 24 KiB round limit", () => {
  const { source, plan } = fullPlan();
  assert.equal(plan.manifest.protocol, STAGING_PROTOCOL);
  assert.equal(plan.manifest.run, run);
  const sizes = plan.chunks.map(chunk => Buffer.byteLength(JSON.stringify(chunk)));
  assert.ok(sizes.every(size => size <= MAX_STAGE_BYTES));
  assert.ok(Buffer.byteLength(JSON.stringify(plan.manifest)) <= MAX_STAGE_BYTES);
  const indexed = plan.manifest.segments[0]!;
  assert.equal(indexed.digest, hash(source.bytes));
  assert.equal(indexed.frameCount, scan(source.bytes).frames.length);
  let delivered = 0;
  for (const chunk of plan.chunks) delivered += chunk.frames.length;
  assert.equal(delivered, indexed.frameCount);
  plan.chunks.forEach((chunk, index) => {
    assert.equal(chunk.index, index + 1);
    assert.equal(chunk.total, plan.chunks.length);
    assert.equal(chunk.manifest, plan.manifest.digest);
  });
  assert.throws(() => planStaging([source], run, 256), /capacity/);
  // 小容量下同样保证每个数据片都不越过现场上限。
  const tight = multiChunk();
  for (const chunk of tight.plan.chunks) {
    assert.ok(Buffer.byteLength(JSON.stringify(chunk)) <= 700);
  }
});

test("frames arrive out of order and with a middle gap but the tail still confirms", () => {
  const { plan } = multiChunk();
  const gapIndex = 5;
  const gapSequences = new Set(plan.chunks[gapIndex]!.frames.map(frame => frame.sequence));
  const session = startSession(parseManifest(plan.manifest));
  for (const index of [...plan.chunks.keys()].reverse()) {
    if (index === gapIndex) continue;
    const result = acceptChunk(session, plan.chunks[index]);
    assert.equal(result.accepted, true);
  }
  assert.equal(session.complete, false);
  const progress = stageProgress(session);
  assert.equal(progress.complete, false);
  const missing = progress.missingSegments.find(row => row.label === "Tape")!;
  assert.deepEqual([...missing.missingFrames].sort((a, b) => a - b), [...gapSequences].sort((a, b) => a - b));
  // 中段缺帧把测区 5 的确认窗口切成两段，尾部读数仍然独立成立。
  const zone5 = progress.zones.find(row => row.zone === 5)!;
  assert.deepEqual(zone5.pending, [[14, 18]]);
  const current = currentReport(session);
  assert.deepEqual(current.zones.find(row => row.zone === 5)!.windows.map(w => [w.from, w.to]),
    [[10, 14], [18, 22]]);
  assert.deepEqual(current.zones.find(row => row.zone === 6)!.windows.map(w => [w.from, w.to]),
    [[10, 22]]);
});

test("filling the gap completes the session and the rebuilt bytes replay the original receipt", () => {
  const { source, plan } = multiChunk();
  const session = startSession(parseManifest(plan.manifest));
  for (const index of plan.chunks.keys()) {
    if (index === 5) continue;
    acceptChunk(session, plan.chunks[index]);
  }
  assert.equal(session.complete, false);
  const closing = acceptChunk(session, plan.chunks[5]);
  assert.equal(closing.accepted, true);
  assert.equal(closing.complete, true);
  assert.equal(session.complete, true);
  const rebuilt = rebuildSession(session);
  assert.deepEqual(rebuilt.map(item => item.label), ["Tape"]);
  assert.ok(rebuilt[0]!.bytes.equals(source.bytes));
  assert.deepEqual(verify(rebuilt, session.envelope), { verified: true });
});

test("re-delivering the same chunk is idempotent and never changes confirmed results", () => {
  const { plan } = multiChunk();
  const session = startSession(parseManifest(plan.manifest));
  acceptChunk(session, plan.chunks[0]);
  const before = JSON.stringify(session.accepted);
  const again = acceptChunk(session, plan.chunks[0]);
  assert.equal(again.accepted, true);
  assert.equal(again.duplicate, true);
  assert.equal(JSON.stringify(session.accepted), before);
  assert.equal(session.chunks, 1);
  assert.equal(session.duplicateChunks, 1);
  const progress = stageProgress(session);
  assert.equal(progress.duplicateChunks, 1);
  acceptChunk(session, JSON.parse(JSON.stringify(plan.chunks[0])));
  assert.equal(session.chunks, 1);
  assert.equal(session.duplicateChunks, 2);
});

test("progress reports previously confirmed, newly confirmed and pending ranges against an earlier receipt", () => {
  // 前次凭据来自一份尾部完整、缺 14 刻度 probe-1/2 的采集包：确认窗口 [10,14)+[18,22)。
  const priorRows = records().filter(row =>
    !(row.kind === "sample" && (row.probe === 1 || row.probe === 2) && row.at === 14));
  const previous = issue([volume("Tape", priorRows)], run);
  assert.deepEqual(
    previous.receipt.report.zones.find(z => z.zone === 5)!.windows.map(w => [w.from, w.to]),
    [[10, 14], [18, 22]],
  );
  const { plan } = multiChunk();
  const session = startSession(parseManifest(plan.manifest));
  // 续收第一轮仍扣住承载 14 刻度缺口的第 6 片。
  for (const index of plan.chunks.keys()) {
    if (index === 5) continue;
    acceptChunk(session, plan.chunks[index]);
  }
  const partial = stageProgress(session, previous);
  const zone5 = partial.zones.find(row => row.zone === 5)!;
  assert.deepEqual(zone5.previouslyConfirmed, [[10, 14], [18, 22]]);
  assert.deepEqual(zone5.newlyConfirmed, []);
  assert.deepEqual(zone5.pending, [[14, 18]]);
  // 补交缺口片后，新增范围独立可确认，前次已确认范围保持不动。
  acceptChunk(session, plan.chunks[5]);
  const grown = stageProgress(session, previous);
  const grownZone5 = grown.zones.find(row => row.zone === 5)!;
  assert.deepEqual(grownZone5.previouslyConfirmed, [[10, 14], [18, 22]]);
  assert.deepEqual(grownZone5.newlyConfirmed, [[14, 18]]);
  assert.deepEqual(grownZone5.pending, []);
  assert.equal(grown.complete, true);
});

test("tampered frame, foreign manifest and malformed chunk are rejected without poisoning the session", () => {
  const { plan } = multiChunk();
  const session = startSession(parseManifest(plan.manifest));
  assert.equal(acceptChunk(session, plan.chunks[0]).accepted, true);
  const tampered = structuredClone(plan.chunks[1]!);
  tampered.frames[0]!.data = Buffer.from([1, 2, 3, 4]).toString("base64");
  const rejected = acceptChunk(session, tampered);
  assert.equal(rejected.accepted, false);
  assert.equal(session.rejectedChunks, 1);
  const foreign = structuredClone(plan.chunks[1]!);
  foreign.manifest = "a".repeat(64);
  foreign.digest = "b".repeat(64);
  assert.equal(acceptChunk(session, foreign).accepted, false);
  assert.equal(acceptChunk(session, { junk: true }).accepted, false);
  // 干净的原片随后仍可正常入账。
  const clean = acceptChunk(session, plan.chunks[1]);
  assert.equal(clean.accepted, true);
  assert.equal(clean.duplicate, false);
});

test("a chunk carrying the same sequence with conflicting content is refused", () => {
  const { plan } = multiChunk();
  const session = startSession(parseManifest(plan.manifest));
  acceptChunk(session, plan.chunks[0]);
  const evil = structuredClone(plan.chunks[0]!);
  const frame = evil.frames[0]!;
  const bytes = Buffer.from(frame.data, "base64");
  bytes[bytes.length - 1] ^= 0xff;
  frame.data = bytes.toString("base64");
  const result = acceptChunk(session, evil);
  assert.equal(result.accepted, false);
  assert.match(result.reason ?? "", /digest/);
});

test("diagnostics stay readable while the middle gap remains outstanding", () => {
  const { plan } = multiChunk();
  const session = startSession(parseManifest(plan.manifest));
  for (const index of plan.chunks.keys()) {
    if (index === 5) continue;
    acceptChunk(session, plan.chunks[index]);
  }
  const diagnosis = diagnoseSession(session);
  assert.equal(diagnosis.issues.length, 0);
  const tape = diagnosis.volumes.find(row => row.label === "Tape")!;
  assert.ok(tape.decoded > 0);
  assert.equal(tape.faults.length, 0);
});

test("a damaged source tape cannot be staged until its framing is repaired", () => {
  const rows = records();
  const broken = rows.map((row, index) => writeRecord(row, index + 1));
  broken[10]![19]! ^= 0x80;
  const damaged = { label: "Tape", bytes: Buffer.concat(broken) };
  assert.throws(() => planStaging([damaged], run, MAX_STAGE_BYTES), /intact framing/);
});
