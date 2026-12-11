import { lstat, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type { Volume } from "../trials/collect.js";
import type { Envelope } from "./package.js";

interface Entry {
  label: string;
  file: string;
  fingerprint?: string;
}

function entries(raw: unknown): Entry[] {
  if (!Array.isArray(raw) || raw.length > 32) throw new Error("invalid volume manifest");
  return raw.map(item => {
    if (!item || typeof item !== "object" ||
        typeof item.label !== "string" || typeof item.file !== "string" || !item.file ||
        (item.fingerprint !== undefined && !/^[a-f0-9]{64}$/.test(item.fingerprint))) {
      throw new Error("invalid volume manifest entry");
    }
    return item;
  });
}

export async function loadVolumes(manifest: string): Promise<Volume[]> {
  const file = await realpath(manifest);
  const base = dirname(file);
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size > 64 * 1024) throw new Error("invalid manifest file size");
  const volumes = [];
  let total = 0;
  for (const entry of entries(JSON.parse(await readFile(file, "utf8")))) {
    if (isAbsolute(entry.file)) throw new Error("use a relative volume path");
    const path = await realpath(resolve(base, entry.file));
    const location = relative(base, path);
    if (!location || location === ".." || location.startsWith("../") || isAbsolute(location)) {
      throw new Error("volume is outside manifest folder");
    }
    const { size, isRegular } = await lstat(path).then(s => ({ size: s.size, isRegular: s.isFile() }));
    if (!isRegular || size > 8 * 1024 * 1024 || total + size > 24 * 1024 * 1024) {
      throw new Error("invalid volume file size");
    }
    const bytes = await readFile(path);
    total += bytes.length;
    if (bytes.length > 8 * 1024 * 1024 || total > 24 * 1024 * 1024) throw new Error("volume changed while taking in");
    volumes.push({ label: entry.label, bytes, ...(entry.fingerprint ? { expected: entry.fingerprint } : {}) });
  }
  return volumes;
}

export async function saveReceipt(file: string, value: Envelope): Promise<void> {
  await writeFile(file, JSON.stringify(value) + "\n", { flag: "wx" });
}

export async function loadReceipt(file: string): Promise<Envelope> {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size > 5 * 1024 * 1024) throw new Error("invalid receipt file size");
  const result = JSON.parse(await readFile(file, "utf8"));
  if (!result || result.format !== "span-trial/1" || typeof result.fingerprint !== "string" ||
      typeof result.receipt !== "object" || !result.receipt ||
      !Number.isInteger(result.receipt.run) || !Array.isArray(result.receipt.sources) || result.receipt.sources.length > 32) {
    throw new Error("invalid receipt");
  }
  return result;
}
