import type { Trial } from "./reconcile.js";
import type { Report } from "./windows.js";

export interface TransferRow {
  run: number;
  zone: number;
  probe: number;
  at: number;
  state: string;
  reading: number | null;
}
export interface Transfer {
  heading: string;
  csv: string;
  rowCount: number;
  omitted: { zone: number; state: string; count: number }[];
}

const columns = ["run", "zone", "probe", "at", "state", "reading"] as const;

export function exportCells(
  trial: Trial,
  report: Report,
  request: { from: number; to: number; zones: number[]; confirmedOnly: boolean; byteLimit: number },
): Transfer {
  const { from, to, confirmedOnly, byteLimit } = request;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || from >= to ||
      !Number.isSafeInteger(byteLimit) || byteLimit < 32 || byteLimit > 12 * 1024 * 1024) {
    throw new Error("invalid export range");
  }
  const zones = new Set(request.zones);
  if (!zones.size || zones.size !== request.zones.length) throw new Error("invalid zone selection");
  const reports = new Map(report.zones.map(item => [item.zone, item]));
  for (const zone of zones) {
    if (!reports.has(zone)) throw new Error("unknown zone: " + zone);
  }
  const omitted = new Map<string, Transfer["omitted"][number]>();
  const rows: string[] = [];
  const heading = columns.join(",") + "\n";
  let bytes = Buffer.byteLength(heading);
  const current = new Map<number, number>();
  const ordered = trial.cells.filter(item => zones.has(item.zone))
    .sort((a, b) => a.zone - b.zone || a.at - b.at || a.probe - b.probe);
  for (const cell of ordered) {
    if (cell.at < from || cell.at >= to) continue;
    const windows = reports.get(cell.zone)!.windows;
    let position = current.get(cell.zone) ?? 0;
    while (position < windows.length && windows[position].to <= cell.at) position++;
    current.set(cell.zone, position);
    if (confirmedOnly && (position >= windows.length || windows[position].from > cell.at)) {
      const code = cell.state === "ok" ? "zone-incomplete" : cell.state;
      const key = cell.zone + ":" + code;
      const prior = omitted.get(key) ?? { zone: cell.zone, state: code, count: 0 };
      prior.count++;
      omitted.set(key, prior);
      continue;
    }
    const row: TransferRow = {
      run: trial.run, zone: cell.zone, probe: cell.probe, at: cell.at, state: cell.state, reading: cell.value,
    };
    const line = columns.map(key => row[key] ?? "").join(",") + "\n";
    bytes += Buffer.byteLength(line);
    if (bytes > byteLimit) throw new Error("export would exceed byte limit");
    rows.push(line);
  }
  return { heading, csv: heading + rows.join(""), rowCount: rows.length, omitted: [...omitted.values()] };
}
