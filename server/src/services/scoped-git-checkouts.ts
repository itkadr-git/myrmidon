import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { Db } from "@myrmidon/db";
import { forbidden } from "../errors.js";
import { createScopedGitLauncher } from "./scoped-git-launcher.js";

export const scopedGitRunId = z.string().guid().regex(/^[0-9a-f-]+$/);
const bindingSchema = z.strictObject({
  companyId: z.string().guid(),
  agentId: z.string().guid(),
  runId: scopedGitRunId,
  repository: z.string().max(300).regex(/^[a-z0-9-]+\/[a-z0-9_.-]+$/),
  checkout: z.string().max(100).regex(/^[a-zA-Z0-9_-]+$/),
});

async function loadBinding(root: string, companyId: string, runId: string) {
  try {
    if (!scopedGitRunId.safeParse(runId).success || !path.isAbsolute(root)) throw new Error();
    const uid = process.getuid?.();
    const privateRoot = path.join(root, runId);
    for (const dir of [root, privateRoot]) {
      const stat = await lstat(dir);
      if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0 || await realpath(dir) !== dir) {
        throw new Error();
      }
    }
    const file = await open(path.join(privateRoot, "binding.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o077) !== 0 || stat.nlink !== 1 || stat.size > 4096) {
        throw new Error();
      }
      const binding = bindingSchema.parse(JSON.parse(await file.readFile("utf8")));
      if (binding.companyId !== companyId || binding.runId !== runId) throw new Error();
      return { privateRoot, binding };
    } finally {
      await file.close();
    }
  } catch {
    throw forbidden("Invalid Git checkout binding");
  }
}

/** Only reads manifests provisioned by the server, never agent workspaces. */
export function createScopedGitCommitService(db: Db, root: string) {
  return async (companyId: string, runId: string, request: unknown) => {
    const { privateRoot, binding } = await loadBinding(root, companyId, runId);
    return createScopedGitLauncher({ db, privateRoot })(binding, request);
  };
}