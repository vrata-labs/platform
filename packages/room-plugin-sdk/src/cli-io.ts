import { constants } from "node:fs";
import { lstat, open, realpath, rename, stat, unlink } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

export class RoomPluginCliError extends Error {
  constructor(readonly code: string, readonly exitCode: 2 | 3 | 4 | 5) {
    super(code);
    this.name = "RoomPluginCliError";
  }
}

export function checkLocalPath(path: string): void {
  if (!path || path.includes("\0") || (!isAbsolute(path) && /^[a-z][a-z0-9+.-]*:/i.test(path))) {
    throw new RoomPluginCliError("local_path_required", 2);
  }
}

/** Regular local files only; size is bounded both before allocation and while reading. */
export async function readRoomPluginFile(path: string, maximum: number, sizeCode: string): Promise<Uint8Array> {
  checkLocalPath(path);
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile()) throw new RoomPluginCliError("input_not_regular", 4);
    if (stat.size > maximum) throw new RoomPluginCliError(sizeCode, 3);
    const parts: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const buffer = Buffer.alloc(Math.min(64 * 1024, maximum + 1 - total));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) return Buffer.concat(parts, total);
      total += bytesRead;
      if (total > maximum) throw new RoomPluginCliError(sizeCode, 3);
      parts.push(buffer.subarray(0, bytesRead));
    }
  } catch (error) {
    if (error instanceof RoomPluginCliError) throw error;
    throw new RoomPluginCliError("io_error", 4);
  } finally {
    await handle?.close().catch(() => {});
  }
}

export function decodeRoomPluginFile(bytes: Uint8Array): string {
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new RoomPluginCliError("invalid_utf8", 3); }
}

interface ResolvedOutputTarget {
  canonicalParent: string;
  parentKey: string;
  name: string;
  canonicalPath: string;
  fileId: string | null;
  exists: boolean;
}

function fileIdFromStats(stats: { dev: bigint; ino: bigint }): string | null {
  return stats.dev !== 0n || stats.ino !== 0n ? `${stats.dev}:${stats.ino}` : null;
}

async function resolveOutputTarget(path: string, strict: boolean): Promise<ResolvedOutputTarget | null> {
  checkLocalPath(path);
  if (/[\\/]$/.test(path)) {
    if (strict) throw new RoomPluginCliError("output_not_regular", 4);
    return null;
  }
  let target;
  try {
    target = await lstat(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      if (strict) throw new RoomPluginCliError("io_error", 4);
      return null;
    }
  }
  if (target && !target.isFile()) {
    if (strict) throw new RoomPluginCliError("output_not_regular", 4);
    return null;
  }
  let canonicalParent: string;
  let parentKey: string;
  try {
    canonicalParent = await realpath(dirname(path));
    const parentStat = await stat(canonicalParent, { bigint: true });
    if (!parentStat.isDirectory()) {
      if (strict) throw new RoomPluginCliError("io_error", 4);
      return null;
    }
    parentKey = fileIdFromStats(parentStat) ?? canonicalParent;
  } catch (error) {
    if (error instanceof RoomPluginCliError) throw error;
    if (strict) throw new RoomPluginCliError("io_error", 4);
    return null;
  }
  const name = basename(path);
  const fileId = target ? fileIdFromStats(target) : null;
  return {
    canonicalParent,
    parentKey,
    name,
    canonicalPath: join(canonicalParent, name),
    fileId,
    exists: target !== undefined
  };
}

async function probeExclusivePaths(
  paths: readonly string[],
  strict: boolean,
  isDirect: boolean
): Promise<"ok" | "enametoolong"> {
  const createdPaths: string[] = [];
  const createdFileIds = new Set<string>();
  try {
    for (const probePath of paths) {
      let handle;
      try {
        handle = await open(probePath, "wx", 0o600);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EEXIST") {
          if (!isDirect) {
            throw new RoomPluginCliError("cli_usage", 2);
          }
          try {
            const existing = await lstat(probePath, { bigint: true });
            const existingId = fileIdFromStats(existing);
            if (existingId === null || createdFileIds.has(existingId)) {
              throw new RoomPluginCliError("cli_usage", 2);
            }
          } catch (statError) {
            if (statError instanceof RoomPluginCliError) throw statError;
          }
          if (strict) throw new RoomPluginCliError("io_error", 4);
          return "ok";
        }
        if (code === "ENAMETOOLONG" && !isDirect) {
          return "enametoolong";
        }
        if (strict) throw new RoomPluginCliError("io_error", 4);
        return "ok";
      }
      createdPaths.push(probePath);
      try {
        const probeStat = await handle.stat({ bigint: true });
        const fileId = fileIdFromStats(probeStat);
        if (fileId !== null) {
          if (createdFileIds.has(fileId)) {
            throw new RoomPluginCliError("cli_usage", 2);
          }
          createdFileIds.add(fileId);
        }
      } catch (error) {
        if (error instanceof RoomPluginCliError) throw error;
        if (strict) throw new RoomPluginCliError("io_error", 4);
        return "ok";
      } finally {
        await handle.close().catch(() => {});
      }
    }
    return "ok";
  } finally {
    for (const created of createdPaths) {
      await unlink(created).catch(() => {});
    }
  }
}

async function probeDistinctNamesInDirectory(
  canonicalParent: string,
  names: readonly string[],
  strict: boolean,
  allowDirectFallback: boolean
): Promise<void> {
  if (names.length < 2) return;
  const prefix = `.vrata-plugin-check-${randomBytes(8).toString("hex")}-`;
  const prefixedPaths = names.map(name => join(canonicalParent, `${prefix}${name}`));
  const result = await probeExclusivePaths(prefixedPaths, strict, false);
  if (result === "enametoolong") {
    if (!allowDirectFallback) {
      if (strict) throw new RoomPluginCliError("io_error", 4);
      return;
    }
    const directPaths = names.map(name => join(canonicalParent, name));
    await probeExclusivePaths(directPaths, strict, true);
  }
}

/**
 * Refuses coinciding output destinations (both between outputs and against input files,
 * including new names that collide under the target filesystem's own naming rules)
 * before writing anything, preserving existing original files.
 */
export async function checkDistinctRoomPluginPaths(
  outputs: readonly string[],
  inputs: readonly string[],
  strict: boolean
): Promise<void> {
  const unresolvedLexicalOutputs = new Set<string>();
  const canonicalOutputs = new Set<string>();
  const outputParentEntries = new Set<string>();
  const outputFileIds = new Set<string>();
  const probeGroups = new Map<string, { canonicalParent: string; targets: ResolvedOutputTarget[] }>();

  for (const output of outputs) {
    checkLocalPath(output);
    const resolved = await resolveOutputTarget(output, strict);
    if (resolved !== null) {
      if (canonicalOutputs.has(resolved.canonicalPath)) throw new RoomPluginCliError("cli_usage", 2);
      canonicalOutputs.add(resolved.canonicalPath);

      const parentEntryKey = `${resolved.parentKey}\0${resolved.name}`;
      if (outputParentEntries.has(parentEntryKey)) throw new RoomPluginCliError("cli_usage", 2);
      outputParentEntries.add(parentEntryKey);

      if (resolved.fileId !== null) {
        if (outputFileIds.has(resolved.fileId)) throw new RoomPluginCliError("cli_usage", 2);
        outputFileIds.add(resolved.fileId);
      } else {
        let group = probeGroups.get(resolved.parentKey);
        if (group === undefined) {
          group = { canonicalParent: resolved.canonicalParent, targets: [] };
          probeGroups.set(resolved.parentKey, group);
        }
        group.targets.push(resolved);
      }
    } else {
      const lexical = resolve(output);
      if (unresolvedLexicalOutputs.has(lexical)) throw new RoomPluginCliError("cli_usage", 2);
      unresolvedLexicalOutputs.add(lexical);
    }
  }

  for (const group of probeGroups.values()) {
    if (group.targets.length < 2) continue;
    const allowDirectFallback = group.targets.every(target => !target.exists);
    await probeDistinctNamesInDirectory(
      group.canonicalParent,
      group.targets.map(target => target.name),
      strict,
      allowDirectFallback
    );
  }

  for (const input of inputs) {
    checkLocalPath(input);
    const lexical = resolve(input);
    if (unresolvedLexicalOutputs.has(lexical)) throw new RoomPluginCliError("cli_usage", 2);
    if (!/[\\/]$/.test(input)) {
      try {
        const canonicalParent = await realpath(dirname(input));
        const inputName = basename(input);
        const entryPath = join(canonicalParent, inputName);
        if (canonicalOutputs.has(entryPath)) throw new RoomPluginCliError("cli_usage", 2);
        const parentStat = await stat(canonicalParent, { bigint: true });
        const parentKey = fileIdFromStats(parentStat) ?? canonicalParent;
        if (outputParentEntries.has(`${parentKey}\0${inputName}`)) throw new RoomPluginCliError("cli_usage", 2);
      } catch (error) {
        if (error instanceof RoomPluginCliError) throw error;
      }
    }
    try {
      const canonicalInput = await realpath(input);
      if (canonicalOutputs.has(canonicalInput)) throw new RoomPluginCliError("cli_usage", 2);
      const inputStat = await stat(canonicalInput, { bigint: true });
      const fileId = fileIdFromStats(inputStat);
      if (fileId !== null && outputFileIds.has(fileId)) throw new RoomPluginCliError("cli_usage", 2);
    } catch (error) {
      if (error instanceof RoomPluginCliError) throw error;
    }
  }
}

/** Explicit output only. Validation finishes first; failures never truncate an existing file. */
export async function writeRoomPluginFile(path: string, bytes: Uint8Array): Promise<void> {
  checkLocalPath(path);
  const temporary = join(dirname(path), `.vrata-plugin-${randomUUID()}.tmp`);
  let handle;
  let temporaryOwned = false;
  try {
    let target;
    try { target = await lstat(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (target && !target.isFile()) throw new RoomPluginCliError("output_not_regular", 4);
    handle = await open(temporary, "wx", 0o600);
    temporaryOwned = true;
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporary, path);
    temporaryOwned = false;
  } catch (error) {
    if (error instanceof RoomPluginCliError) throw error;
    throw new RoomPluginCliError("io_error", 4);
  } finally {
    await handle?.close().catch(() => {});
    if (temporaryOwned) await unlink(temporary).catch(() => {});
  }
}
