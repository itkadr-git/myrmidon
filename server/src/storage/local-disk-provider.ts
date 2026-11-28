import { createHash } from "node:crypto";
import { constants, createReadStream, promises as fs } from "node:fs";
import path from "node:path";
import type { StorageProvider, GetObjectResult, HeadObjectResult } from "./types.js";
import { notFound, badRequest, conflict } from "../errors.js";

function normalizeObjectKey(objectKey: string): string {
  const normalized = objectKey.replace(/\\/g, "/").trim();
  if (!normalized || normalized.startsWith("/")) {
    throw badRequest("Invalid object key");
  }

  const parts = normalized.split("/").filter((part) => part.length > 0);
  if (parts.length === 0 || parts.some((part) => part === "." || part === "..")) {
    throw badRequest("Invalid object key");
  }

  return parts.join("/");
}

function resolveWithin(baseDir: string, objectKey: string): string {
  const normalizedKey = normalizeObjectKey(objectKey);
  const resolved = path.resolve(baseDir, normalizedKey);
  const base = path.resolve(baseDir);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) {
    throw badRequest("Invalid object key path");
  }
  return resolved;
}

async function statOrNull(filePath: string) {
  try {
    return await fs.stat(filePath);
  } catch {
    return null;
  }
}

function missing(error: NodeJS.ErrnoException) {
  if (error.code === "ENOENT") return null;
  throw error;
}

function recoveryDirectory(file: string) {
  return path.join(path.dirname(file), `.migration-${path.basename(file)}`);
}

async function matchesDigest(file: string, expected: string) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(missing);
  if (!handle) return true;
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) return false;
    const hash = createHash("sha256");
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
    const after = await fs.lstat(file, { bigint: true }).catch(missing);
    return hash.digest("hex") === expected && after?.dev === before.dev && after.ino === before.ino
      && after.size === before.size && after.mtimeNs === before.mtimeNs && after.ctimeNs === before.ctimeNs;
  } finally {
    await handle.close();
  }
}

async function matchesStagedPublication(file: string, directory: string) {
  const staged = await fs.lstat(path.join(directory, "upload")).catch(missing);
  if (!staged) return true;
  const published = await fs.lstat(file).catch(missing);
  // While staging exists, only our hard link can be a valid publication.
  return !published || (staged.isFile() && published.dev === staged.dev && published.ino === staged.ino);
}

export function createLocalDiskStorageProvider(baseDir: string): StorageProvider {
  const root = path.resolve(baseDir);

  return {
    id: "local_disk",

    async putObject(input) {
      const targetPath = resolveWithin(root, input.objectKey);
      const dir = path.dirname(targetPath);
      await fs.mkdir(dir, { recursive: true });

      if (input.reservedForRecovery) {
        // The journaled random key also owns a private staging directory. Only
        // complete uploads are linked into the public namespace, without overwrite.
        const recovery = recoveryDirectory(targetPath);
        await fs.mkdir(recovery, { mode: 0o700 });
        const staged = path.join(recovery, "upload");
        const handle = await fs.open(staged, "wx", 0o600);
        try {
          await handle.writeFile(input.body);
          if ((await handle.stat()).size !== input.contentLength) throw new Error("Incomplete storage object");
          await handle.sync();
        } finally {
          await handle.close();
        }
        await fs.link(staged, targetPath);
        await fs.unlink(staged);
        await fs.rmdir(recovery);
        return;
      }
      const tempPath = `${targetPath}.tmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      await fs.writeFile(tempPath, input.body);
      await fs.rename(tempPath, targetPath);
    },

    async getObject(input): Promise<GetObjectResult> {
      const filePath = resolveWithin(root, input.objectKey);
      const stat = await statOrNull(filePath);
      if (!stat || !stat.isFile()) {
        throw notFound("Object not found");
      }
      const streamOptions = input.range
        ? { start: input.range.start, end: input.range.end }
        : undefined;
      const contentLength = input.range
        ? input.range.end - input.range.start + 1
        : stat.size;
      return {
        stream: createReadStream(filePath, streamOptions),
        contentLength,
        lastModified: stat.mtime,
      };
    },

    async headObject(input): Promise<HeadObjectResult> {
      const filePath = resolveWithin(root, input.objectKey);
      const stat = await statOrNull(filePath);
      if (!stat || !stat.isFile()) {
        return { exists: false };
      }
      return {
        exists: true,
        contentLength: stat.size,
        lastModified: stat.mtime,
      };
    },

    async verifyMigrationObject(objectKey, sha256) {
      const file = resolveWithin(root, objectKey);
      const directory = recoveryDirectory(file);
      const captured = path.join(directory, "captured");
      const recovery = await fs.lstat(directory).catch(missing);
      if (recovery && !recovery.isDirectory()) throw conflict("Invalid storage recovery directory");
      if (!await matchesStagedPublication(file, directory) || !await matchesStagedPublication(captured, directory)
        || !await matchesDigest(file, sha256) || !await matchesDigest(captured, sha256)) throw conflict("Storage object changed");
      return recovery !== null || (await fs.lstat(file).catch(missing)) !== null;
    },

    async deleteObject(input): Promise<void> {
      const filePath = resolveWithin(root, input.objectKey);
      try {
        if (input.ifMatch !== undefined) {
          const recovery = recoveryDirectory(filePath);
          try {
            await fs.mkdir(recovery, { mode: 0o700 });
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          }
          if (!(await fs.lstat(recovery)).isDirectory()) throw conflict("Invalid storage recovery directory");
          const captured = path.join(recovery, "captured");
          // The run lock serializes recovery. Capture first and never unlink the
          // public name: a replacement racing the capture is verified as itself.
          if (!await fs.lstat(captured).catch(missing)) {
            await fs.rename(filePath, captured).catch(missing);
          }
          let verified = false;
          try {
            verified = await matchesStagedPublication(captured, recovery) && await matchesDigest(captured, input.ifMatch);
          } catch {
            // An unexpected entry is not safe to delete.
          }
          if (!verified) {
            // Restore without overwriting any arrival at the public name. If
            // restoration is blocked, retain the captured entry for inspection.
            await fs.link(captured, filePath);
            await fs.unlink(captured);
            throw conflict("Storage object changed");
          }
          if (await fs.lstat(filePath).catch(missing)) throw conflict("Storage object changed");
          await fs.unlink(captured).catch(missing);
          await fs.unlink(path.join(recovery, "upload")).catch(missing);
          await fs.rmdir(recovery).catch(missing);
          return;
        }
        await fs.unlink(filePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    },
  };
}
