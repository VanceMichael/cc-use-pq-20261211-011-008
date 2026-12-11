import type { Occurrence, Position } from "./collect.js";
import { signature, type Open, type Record, type Sample, type Seal, type Sensor, type Zero } from "../wire/records.js";

export type SampleState = "ok" | "absent" | "missing" | "conflict" | "unzeroed" | "outside";

export interface SampleCell {
  at: number;
  probe: number;
  zone: number;
  state: SampleState;
  value: number | null;
  refs: Position[];
}
export interface Trial {
  run: number;
  plan?: Open;
  probes: Sensor[];
  cells: SampleCell[];
  declarations: Position[];
  seal?: { record: Seal; ref: Position };
  errors: string[];
}

function unique<T extends Record>(rows: Occurrence<T>[]): Occurrence<T>[] {
  const found = new Map<string, Occurrence<T>>();
  for (const row of rows) {
    const key = signature(row.record);
    if (!found.has(key)) found.set(key, row);
  }
  return [...found.values()];
}

function ofKind<K extends Record["kind"]>(rows: Occurrence[], kind: K): Occurrence<Extract<Record, { kind: K }>>[] {
  return rows.filter((row): row is Occurrence<Extract<Record, { kind: K }>> => row.record.kind === kind);
}

function split<T>(items: T[], key: (row: T) => number): Map<number, T[]> {
  const groups = new Map<number, T[]>();
  for (const item of items) {
    const id = key(item);
    const existing = groups.get(id);
    if (existing) existing.push(item);
    else groups.set(id, [item]);
  }
  return groups;
}

function sampleAt(at: number, probe: Occurrence<Sensor>, sampleRows: Occurrence<Sample>[], zeros: Occurrence<Zero>[]): SampleCell {
  const sensor = probe.record;
  const cell: SampleCell = {
    at, probe: sensor.probe, zone: sensor.zone, state: "missing", value: null, refs: [probe.position],
  };
  if (!sampleRows.length) return cell;
  cell.refs.push(...sampleRows.map(row => row.position));
  if (sampleRows.length > 1) {
    cell.state = "conflict";
    return cell;
  }
  const reading = sampleRows[0].record.reading;
  if (reading === null) {
    cell.state = "absent";
    return cell;
  }
  if (reading < sensor.min || reading > sensor.max) {
    cell.state = "outside";
    return cell;
  }
  if (zeros.length !== 1) {
    cell.state = "unzeroed";
    cell.refs.push(...zeros.map(row => row.position));
    return cell;
  }
  cell.refs.push(zeros[0].position);
  cell.value = (reading - zeros[0].record.bias) / sensor.divisor;
  cell.state = "ok";
  return cell;
}

export function reconcile(run: number, input: Occurrence[]): Trial {
  const out: Trial = { run, cells: [], probes: [], declarations: [], errors: [] };
  const opens = unique(ofKind(input, "open"));
  if (opens.length !== 1) {
    out.errors.push(opens.length ? "contradictory run plans" : "missing run plan");
    return out;
  }
  const { record: plan } = opens[0];
  out.plan = plan;
  out.declarations.push(opens[0].position);
  const sensors = split(unique(ofKind(input, "sensor")), row => row.record.probe);
  const readings = split(unique(ofKind(input, "sample")), row => row.record.probe);
  const zeros = split(unique(ofKind(input, "zero")), row => row.record.probe);
  if (!sensors.size) out.errors.push("no declared probes");
  if (sensors.size > 64 || sensors.size * ((plan.finish - plan.start) / plan.cadence) > 120_000) {
    out.errors.push("declared grid exceeds capacity");
    return out;
  }
  for (const probe of [...sensors.keys()].sort((a, b) => a - b)) {
    const declarations = sensors.get(probe)!;
    if (declarations.length !== 1) {
      out.errors.push("conflicting probe " + probe);
      continue;
    }
    const sensor = declarations[0];
    out.probes.push(sensor.record);
    out.declarations.push(sensor.position);
    const positioned = split(readings.get(probe) ?? [], row => row.record.at);
    for (const time of positioned.keys()) {
      if (time < plan.start || time >= plan.finish || (time - plan.start) % plan.cadence) {
        out.errors.push("off-grid reading " + probe + "/" + time);
      }
    }
    const knownZeros = split(zeros.get(probe) ?? [], row => row.record.at);
    const changes = [...knownZeros.keys()].sort((a, b) => a - b);
    let next = 0;
    let active: Occurrence<Zero>[] = [];
    for (let at = plan.start; at < plan.finish; at += plan.cadence) {
      while (next < changes.length && changes[next] <= at) {
        active = knownZeros.get(changes[next])!;
        next++;
      }
      out.cells.push(sampleAt(at, sensor, positioned.get(at) ?? [], active));
    }
  }
  for (const other of readings.keys()) {
    if (!sensors.has(other)) out.errors.push("undeclared probe " + other);
  }
  const seals = unique(ofKind(input, "seal"));
  if (!seals.length) out.errors.push("run is unsealed");
  else if (seals.length !== 1) out.errors.push("conflicting run seals");
  else {
    const seal = seals[0];
    out.seal = { record: seal.record, ref: seal.position };
    if (seal.record.finish !== plan.finish) out.errors.push("seal time does not match plan");
    if (seal.record.expected !== out.cells.length) out.errors.push("seal cell count does not match plan");
  }
  return out;
}
