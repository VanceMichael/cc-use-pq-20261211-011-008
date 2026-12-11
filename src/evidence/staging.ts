import { hash, scan } from "../wire/frames.js";
import { collect, type Volume } from "../trials/collect.js";
import { byRun } from "../trials/collect.js";
import { inspect, issue, type Envelope } from "./package.js";
import type { Report } from "../trials/windows.js";

/**
 * 分帧续收协议 (span-staging/1)
 *
 * 发送端把每卷按物理帧切开，每帧独立带摘要；接收端按帧累积，缺帧只留下待补
 * 区段，不影响已经独立校验过的帧。同一帧的重复交付按内容摘要去重，不改变已
 * 确认结果。每个分片强制不超过调用方给定的字节上限（现场为 24 KiB）。
 */

export const STAGING_PROTOCOL = "span-staging/1" as const;
export const MAX_STAGE_BYTES = 24 * 1024;

const labelPattern = /^[A-Za-z][A-Za-z0-9_.-]{0,39}$/;
const digestPattern = /^[0-9a-f]{64}$/;

export interface SegmentSpec {
  label: string;
  digest: string;
  size: number;
  frameCount: number;
  frames: { sequence: number; size: number; digest: string }[];
}

export interface StageManifest {
  protocol: typeof STAGING_PROTOCOL;
  kind: "manifest";
  run: number;
  envelope: Envelope;
  segments: SegmentSpec[];
  digest: string;
}

export interface StageChunk {
  protocol: typeof STAGING_PROTOCOL;
  kind: "chunk";
  manifest: string;
  index: number;
  total: number;
  segment: string;
  frames: { sequence: number; data: string; digest: string }[];
  digest: string;
}

interface StoredFrame {
  sequence: number;
  bytes: Buffer;
  digest: string;
}

export interface StageSession {
  protocol: typeof STAGING_PROTOCOL;
  run: number;
  manifest: string;
  envelope: Envelope;
  segments: SegmentSpec[];
  /** 已通过独立摘要校验的帧，按卷名归并。 */
  accepted: Record<string, StoredFrame[]>;
  chunks: number;
  duplicateChunks: number;
  rejectedChunks: number;
  complete: boolean;
}

export interface ZoneStage {
  zone: number;
  previouslyConfirmed: [number, number][];
  newlyConfirmed: [number, number][];
  pending: [number, number][];
}

export interface StageProgress {
  run: number;
  complete: boolean;
  /** 与封卷目标相比仍缺帧的卷，以及缺失帧的序号。 */
  missingSegments: { label: string; missingFrames: number[] }[];
  /** 已被完整重建并通过整卷摘要核对的卷。 */
  rebuiltSegments: string[];
  zones: ZoneStage[];
  chunks: number;
  duplicateChunks: number;
}

export interface StageAcceptance {
  accepted: boolean;
  duplicate: boolean;
  reason?: string;
  label?: string;
  complete: boolean;
}

function digestOf(value: unknown): string {
  return hash(Buffer.from(canonical(value)));
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => JSON.stringify(key) + ":" + canonical(item)).join(",") + "}";
  }
  return JSON.stringify(value);
}

function isDigest(value: unknown): value is string {
  return typeof value === "string" && digestPattern.test(value);
}

function isLabel(value: unknown): value is string {
  return typeof value === "string" && labelPattern.test(value);
}

function frameBytes(data: string): Buffer {
  if (typeof data !== "string" || data.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(data)) {
    throw new Error("invalid frame encoding");
  }
  const bytes = Buffer.from(data, "base64");
  if (bytes.toString("base64") !== data) throw new Error("frame is not canonical base64");
  return bytes;
}

/**
 * 把一组采集卷规划成有序数据分片，每个数据片（一轮转交）不超过 cap 字节。
 * 清单是独立的会话引导件（内含可重开的原凭据），不占用数据轮次，但同样不得
 * 超过现场 24 KiB 的单消息上限。
 */
export function planStaging(volumes: readonly Volume[], run: number, cap: number): {
  manifest: StageManifest;
  chunks: StageChunk[];
} {
  if (!Number.isSafeInteger(cap) || cap < 512 || cap > MAX_STAGE_BYTES) {
    throw new Error("invalid staging capacity");
  }
  const envelope = issue(volumes, run);
  const byLabel = new Map(volumes.map(row => [row.label, row.bytes]));
  const segments: SegmentSpec[] = [];
  const planned: { segment: string; frames: StageChunk["frames"] }[] = [];
  for (const source of envelope.receipt.sources) {
    const bytes = byLabel.get(source.label);
    if (!bytes) throw new Error("receipt source has no volume: " + source.label);
    const scanned = scan(bytes);
    if (scanned.faults.length || scanned.scanned !== bytes.length) {
      throw new Error("volume cannot be staged without intact framing: " + source.label);
    }
    const frames = scanned.frames
      .slice()
      .sort((a, b) => a.sequence - b.sequence)
      .map(frame => {
        const wire = bytes.subarray(frame.offset, frame.offset + frame.length);
        return {
          sequence: frame.sequence,
          size: frame.length,
          digest: hash(wire),
          data: wire.toString("base64"),
        };
      });
    if (!frames.length) throw new Error("volume has no frames: " + source.label);
    const sequences = new Set<number>();
    for (const frame of frames) {
      if (sequences.has(frame.sequence)) throw new Error("duplicate frame sequence in " + source.label);
      sequences.add(frame.sequence);
    }
    segments.push({
      label: source.label,
      digest: source.fingerprint,
      size: bytes.length,
      frameCount: frames.length,
      frames: frames.map(({ sequence, size, digest }) => ({ sequence, size, digest })),
    });
    let open: { segment: string; frames: StageChunk["frames"] } = { segment: source.label, frames: [] };
    const measure = (frames: StageChunk["frames"]): number =>
      Buffer.byteLength(JSON.stringify({
        protocol: STAGING_PROTOCOL, kind: "chunk", manifest: "0".repeat(64),
        index: 1, total: 1, segment: source.label, frames, digest: "0".repeat(64),
      }));
    const flush = () => {
      if (!open.frames.length) return;
      planned.push({ segment: open.segment, frames: open.frames });
      open = { segment: source.label, frames: [] };
    };
    for (const frame of frames) {
      const entry = { sequence: frame.sequence, data: frame.data, digest: frame.digest };
      if (measure([entry]) > cap) {
        throw new Error("single frame exceeds staging capacity");
      }
      if (open.frames.length && measure([...open.frames, entry]) > cap) flush();
      open.frames.push(entry);
    }
    flush();
  }
  const manifestCore = { protocol: STAGING_PROTOCOL, kind: "manifest" as const, run, envelope, segments };
  const manifest: StageManifest = { ...manifestCore, digest: digestOf(manifestCore) };
  if (Buffer.byteLength(JSON.stringify(manifest)) > MAX_STAGE_BYTES) {
    throw new Error("staging manifest exceeds the single-message limit");
  }
  const total = planned.length;
  const chunks: StageChunk[] = planned.map((entry, position) => {
    const core = {
      protocol: STAGING_PROTOCOL, kind: "chunk" as const, manifest: manifest.digest,
      index: position + 1, total, segment: entry.segment, frames: entry.frames,
    };
    return { ...core, digest: digestOf(core) };
  });
  for (const chunk of chunks) {
    if (Buffer.byteLength(JSON.stringify(chunk)) > cap) throw new Error("staging chunk exceeds capacity");
  }
  return { manifest, chunks };
}

export function parseManifest(value: unknown): StageManifest {
  if (!value || typeof value !== "object") throw new Error("invalid staging manifest");
  const input = value as Record<string, unknown>;
  const run = input.run;
  const envelope = input.envelope;
  const segments = input.segments;
  const manifestDigest = input.digest;
  if (input.protocol !== STAGING_PROTOCOL || input.kind !== "manifest" ||
      !Number.isInteger(run) || (run as number) <= 0 || !isDigest(manifestDigest) ||
      !envelope || typeof envelope !== "object" || !Array.isArray(segments) ||
      segments.length < 1 || segments.length > 32) {
    throw new Error("invalid staging manifest header");
  }
  const core = { protocol: input.protocol, kind: input.kind, run, envelope, segments };
  if (digestOf(core) !== manifestDigest) throw new Error("staging manifest digest differs");
  const listed = segments as Array<Record<string, unknown>>;
  const labels = new Set<string>();
  for (const segment of listed) {
    if (!isLabel(segment.label) || labels.has(segment.label as string) ||
        !isDigest(segment.digest) || !Number.isSafeInteger(segment.size) || (segment.size as number) <= 0 ||
        !Array.isArray(segment.frames) || (segment.frames as unknown[]).length < 1) {
      throw new Error("invalid staging segment");
    }
    labels.add(segment.label as string);
    const sequences = new Set<number>();
    for (const frame of segment.frames as Array<Record<string, unknown>>) {
      if (!Number.isInteger(frame.sequence) || (frame.sequence as number) <= 0 ||
          sequences.has(frame.sequence as number) || !Number.isSafeInteger(frame.size) || (frame.size as number) < 24 ||
          !isDigest(frame.digest)) {
        throw new Error("invalid staging frame index");
      }
      sequences.add(frame.sequence as number);
    }
  }
  return value as StageManifest;
}

export function startSession(manifest: StageManifest): StageSession {
  const checked = parseManifest(manifest);
  return {
    protocol: STAGING_PROTOCOL,
    run: checked.run,
    manifest: checked.digest,
    envelope: checked.envelope,
    segments: checked.segments.map(segment => ({ ...segment, frames: segment.frames.map(frame => ({ ...frame })) })),
    accepted: Object.fromEntries(checked.segments.map(segment => [segment.label, []])),
    chunks: 0,
    duplicateChunks: 0,
    rejectedChunks: 0,
    complete: false,
  };
}

/** 还原 JSON 持久化后的会话：帧字节以普通对象落盘，这里转回 Buffer 并复核。 */
export function reviveSession(value: unknown): StageSession {
  if (!value || typeof value !== "object") throw new Error("invalid staging session");
  const input = value as Record<string, unknown>;
  if (input.protocol !== STAGING_PROTOCOL || !Number.isInteger(input.run) || !isDigest(input.manifest) ||
      !input.envelope || typeof input.envelope !== "object" || !Array.isArray(input.segments) ||
      !input.accepted || typeof input.accepted !== "object") {
    throw new Error("invalid staging session header");
  }
  const accepted: StageSession["accepted"] = {};
  for (const [label, frames] of Object.entries(input.accepted as Record<string, unknown>)) {
    if (!isLabel(label) || !Array.isArray(frames)) throw new Error("invalid staging session frames");
    accepted[label] = (frames as Array<Record<string, unknown>>).map(frame => {
      const bytes = Buffer.isBuffer(frame.bytes)
        ? frame.bytes
        : frame.bytes && typeof frame.bytes === "object"
          ? Buffer.from(frame.bytes as unknown as Uint8Array)
          : undefined;
      if (!bytes || !Number.isInteger(frame.sequence) || !isDigest(frame.digest) || hash(bytes) !== frame.digest) {
        throw new Error("stored frame cannot be revived");
      }
      return { sequence: frame.sequence as number, bytes, digest: frame.digest as string };
    });
  }
  const revived: StageSession = {
    protocol: STAGING_PROTOCOL,
    run: input.run as number,
    manifest: input.manifest as string,
    envelope: input.envelope as StageSession["envelope"],
    segments: input.segments as StageSession["segments"],
    accepted,
    chunks: input.chunks as number,
    duplicateChunks: input.duplicateChunks as number,
    rejectedChunks: input.rejectedChunks as number,
    complete: input.complete as boolean,
  };
  // 以清单自身的摘要核对，防止会话文件被篡改后注入错误的封卷视图。
  parseManifest({
    protocol: STAGING_PROTOCOL, kind: "manifest", run: revived.run,
    envelope: revived.envelope, segments: revived.segments, digest: revived.manifest,
  });
  return revived;
}

function parseChunk(value: unknown): StageChunk {
  if (!value || typeof value !== "object") throw new Error("invalid staging chunk");
  const input = value as Record<string, unknown>;
  const index = input.index;
  const total = input.total;
  if (input.protocol !== STAGING_PROTOCOL || input.kind !== "chunk" ||
      !isDigest(input.manifest) || !Number.isInteger(index) || (index as number) < 1 ||
      !Number.isInteger(total) || (total as number) < 1 || (index as number) > (total as number) ||
      !isLabel(input.segment) || !Array.isArray(input.frames) || (input.frames as unknown[]).length < 1 ||
      !isDigest(input.digest)) {
    throw new Error("invalid staging chunk header");
  }
  const core = {
    protocol: input.protocol, kind: input.kind, manifest: input.manifest,
    index, total, segment: input.segment, frames: input.frames,
  };
  if (digestOf(core) !== input.digest) throw new Error("staging chunk digest differs");
  return value as StageChunk;
}

/** 交付一个分片。重复分片保持幂等：已经确认过的帧不会被改变或重复计数。 */
export function acceptChunk(session: StageSession, rawChunk: unknown): StageAcceptance {
  let chunk: StageChunk;
  try {
    chunk = parseChunk(rawChunk);
  } catch (error) {
    session.rejectedChunks++;
    return { accepted: false, duplicate: false, reason: (error as Error).message, complete: session.complete };
  }
  if (chunk.manifest !== session.manifest) {
    session.rejectedChunks++;
    return { accepted: false, duplicate: false, reason: "chunk belongs to another staging session", complete: session.complete };
  }
  const segment = session.segments.find(item => item.label === chunk.segment);
  if (!segment) {
    session.rejectedChunks++;
    return { accepted: false, duplicate: false, reason: "unknown segment: " + chunk.segment, complete: session.complete };
  }
  const planned = new Map(segment.frames.map(frame => [frame.sequence, frame]));
  const stored = session.accepted[chunk.segment]!;
  const known = new Map(stored.map(frame => [frame.sequence, frame]));
  const incoming: StoredFrame[] = [];
  const seen = new Set<number>();
  for (const entry of chunk.frames) {
    if (!entry || !Number.isInteger(entry.sequence) || seen.has(entry.sequence)) {
      session.rejectedChunks++;
      return { accepted: false, duplicate: false, reason: "repeated frame inside chunk", label: chunk.segment, complete: session.complete };
    }
    seen.add(entry.sequence);
    const plan = planned.get(entry.sequence);
    if (!plan || !isDigest(entry.digest) || entry.digest !== plan.digest) {
      session.rejectedChunks++;
      return { accepted: false, duplicate: false, reason: "frame is not part of the manifest", label: chunk.segment, complete: session.complete };
    }
    let bytes: Buffer;
    try {
      bytes = frameBytes(entry.data);
    } catch (error) {
      session.rejectedChunks++;
      return { accepted: false, duplicate: false, reason: (error as Error).message, label: chunk.segment, complete: session.complete };
    }
    if (bytes.length !== plan.size) {
      session.rejectedChunks++;
      return { accepted: false, duplicate: false, reason: "frame size differs from manifest", label: chunk.segment, complete: session.complete };
    }
    if (hash(bytes) !== plan.digest) {
      session.rejectedChunks++;
      return { accepted: false, duplicate: false, reason: "frame digest differs", label: chunk.segment, complete: session.complete };
    }
    const prior = known.get(entry.sequence);
    if (prior) {
      if (!prior.bytes.equals(bytes)) {
        session.rejectedChunks++;
        return { accepted: false, duplicate: false, reason: "frame content conflicts with accepted frame", label: chunk.segment, complete: session.complete };
      }
    } else {
      incoming.push({ sequence: entry.sequence, bytes, digest: plan.digest });
    }
  }
  const duplicate = incoming.length === 0;
  if (duplicate) session.duplicateChunks++;
  else session.chunks++;
  for (const frame of incoming) {
    stored.push(frame);
    known.set(frame.sequence, frame);
  }
  stored.sort((a, b) => a.sequence - b.sequence);
  if (!session.complete) session.complete = isComplete(session);
  return { accepted: true, duplicate, label: chunk.segment, complete: session.complete };
}

function rebuiltVolumes(session: StageSession): { complete: Volume[]; partial: Volume[] } {
  const complete: Volume[] = [];
  const partial: Volume[] = [];
  for (const segment of session.segments) {
    const stored = session.accepted[segment.label]!;
    const ordered = stored.slice().sort((a, b) => a.sequence - b.sequence);
    const bytes = Buffer.concat(ordered.map(frame => frame.bytes));
    const volume = { label: segment.label, bytes };
    if (stored.length === segment.frames.length &&
        ordered.every((frame, index) => frame.sequence === segment.frames[index]!.sequence) &&
        bytes.length === segment.size && hash(bytes) === segment.digest) {
      complete.push(volume);
    } else {
      partial.push(volume);
    }
  }
  return { complete, partial };
}

function isComplete(session: StageSession): boolean {
  const { complete, partial } = rebuiltVolumes(session);
  if (partial.length || complete.length !== session.segments.length) return false;
  try {
    const replay = issue(complete, session.run);
    return replay.fingerprint === session.envelope.fingerprint &&
      JSON.stringify(replay.receipt) === JSON.stringify(session.envelope.receipt);
  } catch {
    return false;
  }
}

/** 用当前已累积的原件（含尚未补齐的卷）独立复算确认窗口。 */
export function currentReport(session: StageSession): Report {
  const volumes: Volume[] = [];
  for (const segment of session.segments) {
    const stored = session.accepted[segment.label]!;
    if (!stored.length) continue;
    volumes.push({ label: segment.label, bytes: Buffer.concat(stored.map(frame => frame.bytes)) });
  }
  return inspect(volumes, session.run).report;
}

function mergeIntervals(intervals: [number, number][]): [number, number][] {
  const sorted = intervals.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: [number, number][] = [];
  for (const interval of sorted) {
    const last = out.at(-1);
    if (last && interval[0] <= last[1]) last[1] = Math.max(last[1], interval[1]);
    else out.push([...interval] as [number, number]);
  }
  return out;
}

function subtractIntervals(scope: [number, number][], covered: [number, number][]): [number, number][] {
  const result: [number, number][] = [];
  for (const interval of scope) {
    let [from, to] = interval;
    for (const block of mergeIntervals(covered)) {
      if (block[1] <= from || block[0] >= to) continue;
      if (block[0] > from) result.push([from, Math.min(block[0], to)]);
      from = Math.max(from, block[1]);
      if (from >= to) break;
    }
    if (from < to) result.push([from, to]);
  }
  return mergeIntervals(result);
}

function windowIntervals(report: Report, zone: number): [number, number][] {
  return mergeIntervals(
    report.zones.find(item => item.zone === zone)?.windows.map(window => [window.from, window.to] as [number, number]) ?? [],
  );
}

/**
 * 对照一份此前已经签发的凭据（可为同一会话早前的状态），给出每个测区：
 * 前次已确认范围、本次续收独立新增的确认范围、仍待补的区段。
 */
export function stageProgress(session: StageSession, previous?: Envelope): StageProgress {
  if (previous && previous.receipt.run !== session.run) {
    throw new Error("previous receipt belongs to a different run");
  }
  const report = currentReport(session);
  const { complete, partial } = rebuiltVolumes(session);
  const missingSegments = session.segments
    .map(segment => {
      const stored = new Set(session.accepted[segment.label]!.map(frame => frame.sequence));
      return {
        label: segment.label,
        missingFrames: segment.frames.filter(frame => !stored.has(frame.sequence)).map(frame => frame.sequence),
      };
    })
    .filter(row => row.missingFrames.length);
  const plan = session.envelope.receipt.report.zones;
  const zones: ZoneStage[] = plan.map(zone => {
    const prior = previous?.receipt.report.zones.find(item => item.zone === zone.zone);
    const previousIntervals = mergeIntervals(
      prior?.windows.map(window => [window.from, window.to] as [number, number]) ?? [],
    );
    const currentIntervals = windowIntervals(report, zone.zone);
    const newly = subtractIntervals(currentIntervals, previousIntervals);
    const target = mergeIntervals(zone.windows.map(window => [window.from, window.to] as [number, number]));
    const pending = subtractIntervals(target, currentIntervals);
    return {
      zone: zone.zone,
      previouslyConfirmed: previousIntervals,
      newlyConfirmed: newly,
      pending,
    };
  });
  return {
    run: session.run,
    complete: session.complete,
    missingSegments,
    rebuiltSegments: complete.map(volume => volume.label).filter(label => !partial.some(part => part.label === label)),
    zones,
    chunks: session.chunks,
    duplicateChunks: session.duplicateChunks,
  };
}

/** 会话完成后重建全部原件，供既有 verify/examine/trace 流程复用。 */
export function rebuildSession(session: StageSession): Volume[] {
  if (!session.complete) throw new Error("staging session is not complete");
  const { complete, partial } = rebuiltVolumes(session);
  if (partial.length) throw new Error("staging session still has partial material");
  return complete;
}

/** 仅基于已接收帧做一次底层采集核对，暴露传输中段缺失造成的断帧。 */
export function diagnoseSession(session: StageSession) {
  const volumes: Volume[] = [];
  for (const segment of session.segments) {
    const stored = session.accepted[segment.label]!;
    if (!stored.length) continue;
    volumes.push({ label: segment.label, bytes: Buffer.concat(stored.map(frame => frame.bytes)) });
  }
  const intake = collect(volumes);
  const groups = byRun(intake);
  return {
    volumes: intake.volumes.map(row => ({
      label: row.label,
      fingerprint: row.fingerprint,
      bytes: row.bytes,
      decoded: row.decoded,
      faults: row.faults,
    })),
    recordCount: groups.get(session.run)?.length ?? 0,
    issues: intake.issues,
  };
}
