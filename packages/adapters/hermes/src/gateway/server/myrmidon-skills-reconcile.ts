import { createHash } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { TextDecoder } from "node:util";

import {
  isPaperclipSkillSourceMissing,
  readPaperclipRuntimeSkillEntries,
  resolveLegacyPaperclipDesiredSkillNames,
} from "@myrmidon/adapter-utils/server-utils";

export const PAPERCLIP_SKILLS_FIELD = "paperclip_skills";

const MAX_SKILLS = 200;
const MAX_FILES = 2048;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = 5 * 1024 * 1024;
const MAX_FIELD_BYTES = 8_000_000;

interface FileDigest { path: string; sha256: string }
interface FilePayload { path: string; base64: string }

export interface GatewaySkillEntry {
  path: string;
  name: string;
  manifest: FileDigest[];
  files: FilePayload[];
}

export interface GatewaySkillsReconcileResult {
  skills: GatewaySkillEntry[];
  desiredSkills: string[];
  expected: Array<{ key: string; name: string; manifest: FileDigest[] }>;
  /**
   * Desired keys with no available runtime entry (deleted / not attached to
   * the company). hermes_local ignores them silently (skills.ts reconcile
   * loops over availableEntries only); the gateway mirrors that: they are
   * skipped and reported in the run log, never fatal.
   */
  unavailable: string[];
}

/** The single place that decides the delivery name of a runtime entry. */
export function resolveGatewaySkillName(entry: { key: string; runtimeName?: string | null }): string {
  return asString(entry.runtimeName) ?? entry.key.split("/").pop() ?? entry.key;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function buildPaperclipSkillsField(
  reconcile: GatewaySkillsReconcileResult | null,
): GatewaySkillEntry[] | undefined {
  return reconcile?.skills;
}

function safePath(rel: string): boolean {
  return rel.length <= 1024 && rel.split("/").every(
    (part) => part !== "." && part !== ".." && /^[a-zA-Z0-9._ -]{1,255}$/.test(part) && part === part.trim(),
  );
}

function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function readSource(source: string, budget: { count: number; bytes: number }) {
  const files = new Map<string, Buffer>();
  const root = await fs.realpath(source);
  async function walk(dir: string, prefix: string) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const rel = `${prefix}${entry.name}`;
      if (!safePath(rel) || ++budget.count > MAX_FILES) throw new Error("invalid or oversized inventory");
      const target = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(target, `${rel}/`);
      } else if (entry.isFile()) {
        const handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const stat = await handle.stat();
          if (!stat.isFile() || stat.size > MAX_FILE_BYTES || budget.bytes + stat.size > MAX_TOTAL_BYTES) {
            throw new Error("skill file exceeds delivery limits or is not regular");
          }
          const bytes = Buffer.alloc(stat.size + 1);
          const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
          if (bytesRead !== stat.size) throw new Error("skill source changed during read");
          files.set(rel, bytes.subarray(0, bytesRead));
          budget.bytes += bytesRead;
        } finally {
          await handle.close();
        }
      } else {
        throw new Error("skill source contains a symlink or special file");
      }
    }
  }
  await walk(root, "");
  return files;
}

export async function reconcileGatewayPaperclipSkills(
  config: Record<string, unknown>,
  options: {
    moduleDir: string;
    onLog?: (line: string) => Promise<void> | void;
    readFile?: (path: string) => Promise<string>;
  },
): Promise<GatewaySkillsReconcileResult | null> {
  if (!Object.prototype.hasOwnProperty.call(config, "paperclipRuntimeSkills")) {
    return null;
  }
  const availableEntries = await readPaperclipRuntimeSkillEntries(config, options.moduleDir);
  // Same desired-set contract as hermes_local (src/server/skills.ts:216-222):
  // resolveLegacyPaperclipDesiredSkillNames returns [] when the config carries
  // no explicit paperclipSkillSync.desiredSkills preference, and an empty
  // desired set delivers nothing. Do not invent a "mount everything" default
  // here — the gateway and local adapters must agree.
  const desiredSkills = resolveLegacyPaperclipDesiredSkillNames(config, availableEntries);
  const desiredSet = new Set(desiredSkills);
  const entries: GatewaySkillEntry[] = [];
  const expected: GatewaySkillsReconcileResult["expected"] = [];
  const budget = { count: 0, bytes: 0 };
  const availableKeys = new Set(availableEntries.map((e) => e.key));
  const unavailable = desiredSkills.filter((key) => !availableKeys.has(key));
  if (unavailable.length > 0) {
    await options.onLog?.(
      `[hermes-gateway] Warning: desired skill(s) with no runtime entry are skipped (same as hermes_local): ${unavailable.join(", ")}\n`,
    );
  }
  for (const entry of availableEntries) {
    if (!desiredSet.has(entry.key)) continue;
    if (isPaperclipSkillSourceMissing(entry)) {
      throw new Error(
        `Cannot start without the required Myrmidon-managed skills: ${entry.key}: skill source is missing`,
      );
    }
    const source = asString(entry.source);
    if (!source) {
      throw new Error(
        `Cannot start without the required Myrmidon-managed skills: ${entry.key}: skill source is missing`,
      );
    }
    const name = resolveGatewaySkillName(entry);
    if (!/^[a-zA-Z0-9._-]{1,255}$/.test(name) || !safePath(name) || entries.length >= MAX_SKILLS) {
      throw new Error(`${entry.key}: invalid skill name or too many skills`);
    }
    let sourceFiles: Map<string, Buffer>;
    try {
      if (options.readFile) {
        // Test seam for legacy single-file fixtures.
        const text = await options.readFile(path.join(source, "SKILL.md"));
        if (typeof text !== "string") throw new Error("invalid SKILL.md");
        sourceFiles = new Map([["SKILL.md", Buffer.from(text)]]);
      } else {
        sourceFiles = await readSource(source, budget);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      throw new Error(`Cannot start without the required Myrmidon-managed skills: ${entry.key}: cannot read the skill source${code ? ` (${code})` : " (invalid inventory or delivery limits)"}`);
    }
    const markdown = sourceFiles.get("SKILL.md");
    const content = markdown && new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(markdown);
    if (!content?.trim()) throw new Error(`${entry.key}: SKILL.md is empty or not text`);
    const paths = [...sourceFiles.keys()].sort((a, b) => a.localeCompare(b));
    const manifest = paths.map((path) => ({ path, sha256: digest(sourceFiles.get(path)!) }));
    if (entry.versionId && !entry.revisionManifest) {
      throw new Error(`${entry.key}: selected revision manifest is missing`);
    }
    if (entry.revisionManifest) {
      const declared = new Map(entry.revisionManifest.map(({ path, sha256 }) => [path, sha256]));
      if (declared.size !== entry.revisionManifest.length || declared.size !== manifest.length
        || manifest.some(({ path, sha256 }) => declared.get(path) !== sha256)) {
        throw new Error(`${entry.key}: skill source does not match the selected revision manifest`);
      }
    }
    const files = paths.map((path) => ({ path, base64: sourceFiles.get(path)!.toString("base64") }));
    entries.push({ path: name, name, manifest, files });
    expected.push({ key: entry.key, name, manifest: manifest.map((file) => ({ ...file })) });
  }
  entries.sort((a, b) => a.path.localeCompare(b.path));
  if (entries.length > 0) {
    await options.onLog?.(
      `[hermes-gateway] Delivering ${entries.length} Myrmidon-managed skill(s) in the run body: ${entries.map((e) => e.name).join(", ")}\n`,
    );
  }
  return { skills: entries, desiredSkills, expected, unavailable };
}

export function factCheckGatewayPaperclipSkills(input: {
  skills: GatewaySkillEntry[];
  expected: GatewaySkillsReconcileResult["expected"];
}): void {
  const present = new Map(input.skills.map((skill) => [skill.name, skill]));
  for (const { key, name, manifest } of input.expected) {
    const skill = present.get(name);
    if (!skill || skill.path !== name || !Array.isArray(skill.files) || !Array.isArray(skill.manifest)
      || skill.files.length !== manifest.length || skill.manifest.length !== manifest.length) {
      throw new Error(`${key} (${name}): incomplete assembled skill inventory`);
    }
    for (const [index, expected] of manifest.entries()) {
      const file = skill.files[index];
      const declared = skill.manifest[index];
      const bytes = Buffer.from(file.base64, "base64");
      if (file.path !== expected.path || declared.path !== expected.path || declared.sha256 !== expected.sha256
        || bytes.toString("base64") !== file.base64 || digest(bytes) !== expected.sha256) {
        throw new Error(`${key} (${name}): assembled skill bytes or paths do not match the source`);
      }
    }
  }
  if (present.size !== input.skills.length || present.size !== input.expected.length
    || Buffer.byteLength(JSON.stringify(input.skills)) > MAX_FIELD_BYTES) {
    throw new Error("Duplicate, unexpected or oversized Myrmidon-managed skill delivery");
  }
}
