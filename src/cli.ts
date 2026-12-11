import { lstat, readFile, writeFile } from "node:fs/promises";
import { inspect, issue, verify } from "./evidence/package.js";
import { loadReceipt, loadVolumes, saveReceipt } from "./evidence/files.js";
import { examine } from "./evidence/examine.js";
import { open, pack, type Transfer } from "./evidence/transfer.js";
import { capture, parseCatalog, triage } from "./trials/register.js";
import { quality } from "./trials/quality.js";
import { compare } from "./trials/compare.js";
import { overlap } from "./trials/overlap.js";
import { convert } from "./wire/describe.js";
import { exportCells } from "./trials/export.js";

function number(text: string, name: string, max = 0xffffffff): number {
  const value = Number(text);
  if (!/^(?:0|[1-9]\d*)$/.test(text) || !Number.isSafeInteger(value) || value > max) {
    throw new Error("invalid " + name);
  }
  return value;
}

async function data(file: string, maximum: number): Promise<unknown> {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size > maximum) throw new Error("input JSON exceeds limit");
  const value = await readFile(file, "utf8");
  if (Buffer.byteLength(value) > maximum) throw new Error("input JSON exceeds limit");
  return JSON.parse(value);
}

function exact(args: string[], count: number): void {
  if (args.length !== count || args.some(arg => arg.length === 0)) throw new Error("wrong argument count");
}

function output(value: unknown): void {
  console.log(JSON.stringify(value));
}

async function inspectCommand(args: string[]): Promise<void> {
  exact(args, 3);
  const [mode, manifest, id] = args;
  const result = inspect(await loadVolumes(manifest), number(id, "run"));
  if (mode === "quality") {
    output(quality(result.trial, result.report));
  } else {
    output({ report: result.report, diagnostics: result.diagnostics });
  }
}

async function checkCommand(args: string[]): Promise<void> {
  const [mode, manifest, file, zone, time] = args;
  exact(args, mode === "trace" ? 5 : 3);
  const volumes = await loadVolumes(manifest);
  const receipt = await loadReceipt(file);
  if (mode === "trace") {
    const result = examine(volumes, receipt, number(zone, "zone"), number(time, "time"));
    if (!result.covered || result.errors.length) process.exitCode = 1;
    output(result);
  } else {
    const result = verify(volumes, receipt);
    if (!result.verified) process.exitCode = 1;
    output(result);
  }
}

async function catalogCommand(args: string[]): Promise<void> {
  const [mode, manifest, primary, secondary, cutoff] = args;
  exact(args, mode === "register" ? 5 : 4);
  const volumes = await loadVolumes(manifest);
  if (mode === "register") {
    output(capture(primary, number(secondary, "revision"), number(cutoff, "receipt time", Number.MAX_SAFE_INTEGER), volumes));
  } else {
    const catalog = parseCatalog(await data(primary, 64 * 1024));
    const result = triage(catalog, volumes, number(secondary, "receipt cutoff", Number.MAX_SAFE_INTEGER));
    output({ ...result, eligible: result.eligible.map(row => row.label) });
  }
}

async function transferCommand(args: string[]): Promise<void> {
  const [mode, source, id, cap, target] = args;
  exact(args, mode === "pack" ? 5 : 2);
  if (mode === "pack") {
    const transfer = pack(await loadVolumes(source), number(id, "run"), number(cap, "capacity"));
    await writeFile(target, JSON.stringify(transfer), { flag: "wx" });
    output({ file: target, verifiedSourceCount: transfer.files.length });
  } else {
    const transfer = await data(source, 40 * 1024 * 1024) as Transfer;
    if (!transfer || !Array.isArray(transfer.files) || !transfer.envelope?.receipt) throw new Error("invalid transfer file");
    const result = open(transfer);
    if (!result.verified) process.exitCode = 1;
    output(result);
  }
}

async function exportCommand(args: string[]): Promise<void> {
  exact(args, 8);
  const [, manifest, id, first, last, areas, kind, cap] = args;
  if (kind !== "all" && kind !== "confirmed") throw new Error("expected all or confirmed export");
  const { trial, report } = inspect(await loadVolumes(manifest), number(id, "run"));
  const result = exportCells(trial, report, {
    from: number(first, "start"), to: number(last, "end"),
    zones: areas.split(",").map(zone => number(zone, "zone")),
    confirmedOnly: kind === "confirmed", byteLimit: number(cap, "byte limit"),
  });
  process.stdout.write(result.csv);
  process.stderr.write(JSON.stringify({ rows: result.rowCount, omitted: result.omitted }) + "\n");
}

async function main(args: string[]): Promise<void> {
  const [command, manifest, primary, target] = args;
  switch (command) {
    case "preview": case "quality":
      return inspectCommand(args);
    case "verify": case "trace":
      return checkCommand(args);
    case "register": case "triage":
      return catalogCommand(args);
    case "pack": case "unpack":
      return transferCommand(args);
    case "export":
      return exportCommand(args);
    case "convert": {
      exact(args, 5);
      const input = await lstat(manifest);
      if (!input.isFile() || input.size > 8 * 1024 * 1024) throw new Error("invalid input tape");
      const version = number(primary, "target version", 2);
      if (version !== 1 && version !== 2) throw new Error("invalid target version");
      const result = convert(await readFile(manifest), version, number(args[4], "candidate budget"));
      if (result.losses.length) process.exitCode = 1;
      else await writeFile(target, result.transformed, { flag: "wx" });
      const { transformed, ...summary } = result;
      output({ ...summary, outputBytes: transformed.length });
      return;
    }
    case "overlap": {
      exact(args, 6);
      const { first, second, from, to, tolerance, pairs } = await data(args[5], 64 * 1024) as {
        first: number; second: number; from: number; to: number; tolerance: number;
        pairs: { reference: number; observed: number }[];
      };
      const run = number(args[4], "run");
      if (args[3] !== "with") throw new Error("expected comparison connector 'with'");
      const a = inspect(await loadVolumes(manifest), run);
      const b = inspect(await loadVolumes(primary), run);
      const primaryZone = a.report.zones.find(z => z.zone === first);
      const secondZone = b.report.zones.find(z => z.zone === second);
      if (!primaryZone || !secondZone || !Array.isArray(pairs)) throw new Error("invalid comparison settings");
      const result = overlap(a.trial, b.trial, primaryZone, secondZone, { from, to, tolerance, pairs });
      output({ ...result, intervals: result.intervals.map(({ leftStates, rightStates, ...row }) =>
        ({ ...row, leftStates: [...leftStates], rightStates: [...rightStates] })) });
      return;
    }
    case "compare":
      exact(args, 3);
      output(compare(await loadReceipt(manifest), await loadReceipt(primary)));
      return;
    case "issue": {
      exact(args, 4);
      const result = issue(await loadVolumes(manifest), number(primary, "run"));
      await saveReceipt(target, result);
      output({ receipt: target, fingerprint: result.fingerprint });
      return;
    }
    default:
      throw new Error("expected preview, quality, issue, verify, trace, compare, register, triage, export, pack, unpack, convert or overlap");
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
