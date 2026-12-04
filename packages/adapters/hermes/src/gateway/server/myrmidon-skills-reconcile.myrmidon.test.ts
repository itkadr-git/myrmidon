import { createHash } from "node:crypto";
import { describe, expect, it, vi, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  buildPaperclipSkillsField,
  factCheckGatewayPaperclipSkills,
  reconcileGatewayPaperclipSkills,
  PAPERCLIP_SKILLS_FIELD,
} from "./myrmidon-skills-reconcile.js";

// myrmidon(1.6.6-HERMES-SKILLS-A): the gateway adapter delivers company
// skills through the run body (paperclip_skills) because the gateway API has
// no profile-skills write endpoint. These tests pin the reconcile + fact-check
// contract: agent-scoped isolation, parallel runs not clobbering each other,
// unassign clearing only the managed entries, the run refusing to start when
// a desired skill cannot be delivered, and the no-op path when the config
// carries no paperclipRuntimeSkills key at all.

const MODULE_DIR = "/nonexistent-module-dir";

function skillConfig(entries: unknown, desiredSkills?: string[]): Record<string, unknown> {
  const config: Record<string, unknown> = { paperclipRuntimeSkills: entries };
  if (desiredSkills) config.paperclipSkillSync = { desiredSkills };
  return config;
}

function skillEntry(key: string, runtimeName: string, source: string) {
  return { key, runtimeName, source };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("reconcileGatewayPaperclipSkills", () => {
  it("returns null when the config carries no paperclipRuntimeSkills key (developer outside the board is unaffected)", async () => {
    const result = await reconcileGatewayPaperclipSkills(
      { apiBaseUrl: "http://gw.local" },
      { moduleDir: MODULE_DIR },
    );
    expect(result).toBeNull();
    expect(buildPaperclipSkillsField(result)).toBeUndefined();
  });

  it("delivers only the desired entries, as {path, name, content} sorted by path", async () => {
    const readFile = vi.fn(async (path: string) => {
      if (path === "/skills/alpha/SKILL.md") return "---\nname: alpha\n---\nAlpha body";
      if (path === "/skills/beta/SKILL.md") return "---\nname: beta\n---\nBeta body";
      throw new Error(`unexpected read: ${path}`);
    });
    const config = skillConfig([
      skillEntry("company/alpha", "alpha", "/skills/alpha"),
      skillEntry("company/beta", "beta", "/skills/beta"),
      skillEntry("company/gamma", "gamma", "/skills/gamma"),
    ]);
    config.paperclipSkillSync = { desiredSkills: ["company/alpha", "company/beta"] };
    const result = await reconcileGatewayPaperclipSkills(config, {
      moduleDir: MODULE_DIR,
      readFile,
    });
    expect(result).not.toBeNull();
    expect(result!.skills.map((s) => s.path)).toEqual(["alpha", "beta"]);
    expect(result!.skills[0]).toMatchObject({ name: "alpha", content: expect.stringContaining("Alpha body") });
    expect(result!.desiredSkills).toEqual(["company/alpha", "company/beta"]);
    expect(readFile).toHaveBeenCalledTimes(2);
  });

  it("OPE-10086: a subsequent run sees the updated skill version after an in-place skill edit", async () => {
    let skillBody = "version 1";
    const readFile = vi.fn(async (path: string) => {
      if (path === "/skills/alpha/SKILL.md") return `---\nname: alpha\n---\n${skillBody}`;
      throw new Error(`unexpected read: ${path}`);
    });
    const config = skillConfig([skillEntry("company/alpha", "alpha", "/skills/alpha")]);
    config.paperclipSkillSync = { desiredSkills: ["company/alpha"] };

    // Run 1 runs with skill v1
    const run1Result = await reconcileGatewayPaperclipSkills(config, { moduleDir: MODULE_DIR, readFile });
    expect(run1Result!.skills[0]).toMatchObject({ name: "alpha", content: expect.stringContaining("version 1") });

    // Skill is edited in place (e.g. company skill file updated)
    skillBody = "version 2";

    // Run 2 runs and sees updated skill v2
    const run2Result = await reconcileGatewayPaperclipSkills(config, { moduleDir: MODULE_DIR, readFile });
    expect(run2Result!.skills[0]).toMatchObject({ name: "alpha", content: expect.stringContaining("version 2") });
  });

  it("throws the board-facing message when a desired skill's source is missing", async () => {
    // Missing sources come through as sourceStatus: "missing" with a
    // placeholder source path (normalizeConfiguredPaperclipRuntimeSkills
    // requires a non-empty source; readPaperclipRuntimeSkillEntries marks the
    // entry missing when the path does not resolve).
    const config = skillConfig(
      [{ ["key"]: "company/broken", runtimeName: "broken", source: "/gone/broken", sourceStatus: "missing" }],
      ["company/broken"],
    );
    await expect(
      reconcileGatewayPaperclipSkills(config, { moduleDir: MODULE_DIR }),
    ).rejects.toThrow(
      "Cannot start without the required Myrmidon-managed skills: company/broken: skill source is missing",
    );
  });

  it("throws when the desired skill's SKILL.md cannot be read", async () => {
    const readFile = vi.fn(async () => {
      throw new Error("ENOENT");
    });
    const config = skillConfig(
      [skillEntry("company/alpha", "alpha", "/skills/alpha")],
      ["company/alpha"],
    );
    await expect(
      reconcileGatewayPaperclipSkills(config, { moduleDir: MODULE_DIR, readFile }),
    ).rejects.toThrow(
      "Cannot start without the required Myrmidon-managed skills: company/alpha: cannot read the skill source (ENOENT)",
    );
  });

  it("two agents' reconciles never share state (agent isolation)", async () => {
    const agentAConfig = skillConfig(
      [skillEntry("company/alpha", "alpha", "/a/alpha")],
      ["company/alpha"],
    );
    const agentBConfig = skillConfig(
      [skillEntry("company/beta", "beta", "/b/beta")],
      ["company/beta"],
    );
    const readFile = vi.fn(async (path: string) => `content of ${path}`);
    const [a, b] = await Promise.all([
      reconcileGatewayPaperclipSkills(agentAConfig, { moduleDir: MODULE_DIR, readFile }),
      reconcileGatewayPaperclipSkills(agentBConfig, { moduleDir: MODULE_DIR, readFile }),
    ]);
    expect(a!.skills.map((s) => s.name)).toEqual(["alpha"]);
    expect(b!.skills.map((s) => s.name)).toEqual(["beta"]);
    const aField = buildPaperclipSkillsField(a);
    const bField = buildPaperclipSkillsField(b);
    expect(aField!.map((s) => s.name)).toEqual(["alpha"]);
    expect(bField!.map((s) => s.name)).toEqual(["beta"]);
    expect(aField).not.toBe(bField);
  });

  it("parallel reconciles of two agents complete without interleaving writes", async () => {
    const readFile = vi.fn(async (path: string) => `content of ${path}`);
    const agentAConfig = skillConfig(
      [skillEntry("company/alpha", "alpha", "/a/alpha")],
      ["company/alpha"],
    );
    const agentBConfig = skillConfig(
      [skillEntry("company/beta", "beta", "/b/beta")],
      ["company/beta"],
    );
    const results = await Promise.all([
      reconcileGatewayPaperclipSkills(agentAConfig, { moduleDir: MODULE_DIR, readFile }),
      reconcileGatewayPaperclipSkills(agentBConfig, { moduleDir: MODULE_DIR, readFile }),
      reconcileGatewayPaperclipSkills(agentAConfig, { moduleDir: MODULE_DIR, readFile }),
      reconcileGatewayPaperclipSkills(agentBConfig, { moduleDir: MODULE_DIR, readFile }),
    ]);
    for (const r of results) {
      expect(r!.skills).toHaveLength(1);
      expect(["alpha", "beta"]).toContain(r!.skills[0].name);
    }
  });

  it("unassign: empty desired list yields an empty delivery (the receiver clears the managed segment)", async () => {
    const config = skillConfig(
      [skillEntry("company/alpha", "alpha", "/skills/alpha")],
      [],
    );
    const result = await reconcileGatewayPaperclipSkills(config, {
      moduleDir: MODULE_DIR,
      readFile: vi.fn(async () => "x"),
    });
    expect(result!.skills).toEqual([]);
    expect(buildPaperclipSkillsField(result)).toBeUndefined();
  });

  it("no explicit preference delivers nothing — the same contract as hermes_local (skills.ts:216-222)", async () => {
    const config = skillConfig([skillEntry("company/alpha", "alpha", "/skills/alpha")]);
    const result = await reconcileGatewayPaperclipSkills(config, {
      moduleDir: MODULE_DIR,
      readFile: vi.fn(async () => "x"),
    });
    expect(result!.skills).toEqual([]);
    expect(result!.desiredSkills).toEqual([]);
  });
});

describe("factCheckGatewayPaperclipSkills", () => {
  it("passes when every expected skill is in the assembled field", () => {
    expect(() =>
      factCheckGatewayPaperclipSkills({
        skills: [{ path: "alpha", name: "alpha", content: "x" }],
        expected: [{ key: "company/alpha", name: "alpha" }],
      }),
    ).not.toThrow();
  });

  it("throws before POST /v1/runs when an expected skill is missing from the assembled field", () => {
    expect(() =>
      factCheckGatewayPaperclipSkills({
        skills: [{ path: "alpha", name: "alpha", content: "x" }],
        expected: [
          { key: "company/alpha", name: "alpha" },
          { key: "company/beta", name: "beta--0123456789" },
        ],
      }),
    ).toThrow(
      "Cannot start without the required Myrmidon-managed skills: company/beta (beta--0123456789): missing from the assembled run-body field",
    );
  });

  it("throws when the field is empty but skills are expected", () => {
    expect(() =>
      factCheckGatewayPaperclipSkills({
        skills: [],
        expected: [{ key: "company/alpha", name: "alpha" }],
      }),
    ).toThrow("Cannot start without the required Myrmidon-managed skills: company/alpha");
  });
});

describe("reconcile + fact-check with hashed runtime names (1.6.6-rc.1 regression)", () => {
  const HASHED = [
    ["company/c1/external-calls", "external-calls--a1b2c3d4e5", "/s/ec"],
    ["paperclip-plugin-tools", "paperclip-plugin-tools--0011223344", "/s/pt"],
    ["paperclipai/bundled/doc-maintenance", "doc-maintenance--5566778899", "/s/dm"],
    ["local/dev-worktree-disk", "dev-worktree-disk--aabbccddee", "/s/dw"],
    ["paperclipai/paperclip/paperclip", "paperclip", "/s/pc"],
  ] as const;

  it("delivers hashed names and the fact-check accepts them", async () => {
    const config = skillConfig(
      HASHED.map(([k, r, src]) => skillEntry(k, r, src)),
      HASHED.map(([k]) => k),
    );
    const result = await reconcileGatewayPaperclipSkills(config, {
      moduleDir: MODULE_DIR,
      readFile: vi.fn(async () => "---\nname: x\n---\nbody"),
    });
    expect(result!.skills.map((s) => s.name).sort()).toEqual(HASHED.map(([, r]) => r).sort());
    // every path is acceptable to the image (_NAME_SAFE: a-z 0-9 . _ -)
    for (const s of result!.skills) expect(s.path).toMatch(/^[a-z0-9._-]+$/);
    expect(() =>
      factCheckGatewayPaperclipSkills({ skills: result!.skills, expected: result!.expected }),
    ).not.toThrow();
  });

  it("a desired key with no runtime entry is skipped and logged, like hermes_local", async () => {
    const onLog = vi.fn();
    const config = skillConfig(
      [skillEntry("company/alpha", "alpha--0011223344", "/s/a")],
      ["company/alpha", "company/gone"],
    );
    const result = await reconcileGatewayPaperclipSkills(config, {
      moduleDir: MODULE_DIR,
      readFile: vi.fn(async () => "x"),
      onLog,
    });
    expect(result!.unavailable).toEqual(["company/gone"]);
    expect(result!.expected).toEqual([{ key: "company/alpha", name: "alpha--0011223344" }]);
    expect(onLog.mock.calls.map((c) => c[0]).join("")).toContain("company/gone");
    expect(() =>
      factCheckGatewayPaperclipSkills({ skills: result!.skills, expected: result!.expected }),
    ).not.toThrow();
  });
});

describe("default file reader (1.6.6-rc.1 regression: Buffer content in the run body)", () => {
  it("reads SKILL.md as text, so the serialized run body carries a string content", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-skill-"));
    try {
      await fs.mkdir(path.join(dir, "alpha"));
      await fs.writeFile(path.join(dir, "alpha", "SKILL.md"), "---\nname: alpha\n---\nТекст", "utf-8");
      const config = skillConfig(
        [skillEntry("company/alpha", "alpha--0011223344", path.join(dir, "alpha"))],
        ["company/alpha"],
      );
      const result = await reconcileGatewayPaperclipSkills(config, { moduleDir: MODULE_DIR });
      const wire = JSON.parse(JSON.stringify({ paperclip_skills: buildPaperclipSkillsField(result) }));
      expect(typeof wire.paperclip_skills[0].content).toBe("string");
      expect(wire.paperclip_skills[0].content).toContain("Текст");
      expect(wire.paperclip_skills[0].path).toBe("alpha--0011223344");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses a non-text or empty SKILL.md before the POST", async () => {
    const config = skillConfig([skillEntry("company/alpha", "alpha", "/s/a")], ["company/alpha"]);
    await expect(
      reconcileGatewayPaperclipSkills(config, {
        moduleDir: MODULE_DIR,
        readFile: vi.fn(async () => Buffer.from("x") as unknown as string),
      }),
    ).rejects.toThrow("SKILL.md is empty or not text");
  });
});

describe("buildPaperclipSkillsField", () => {
  it("returns undefined for a null reconcile (no key in config)", () => {
    expect(buildPaperclipSkillsField(null)).toBeUndefined();
  });

  it("returns undefined for an empty delivery, so JSON drops the field entirely", () => {
    expect(buildPaperclipSkillsField({ skills: [], desiredSkills: [], expected: [], unavailable: [] })).toBeUndefined();
  });

  it("exposes the field name the run body must carry", () => {
    expect(PAPERCLIP_SKILLS_FIELD).toBe("paperclip_skills");
  });
});

it("delivers the exact selected revision inventory, including binary and nested files", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-revision-"));
  const files = {
    "SKILL.md": Buffer.from("---\nname: alpha\n---\nBody\n"),
    "scripts/one": Buffer.from("first\n"),
    "scripts/two": Buffer.from([0, 255, 10]),
    "resources/nested/info.txt": Buffer.from("info\n"),
  };
  try {
    for (const [rel, bytes] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
      await fs.writeFile(path.join(dir, rel), bytes);
    }
    const result = await reconcileGatewayPaperclipSkills(
      skillConfig([skillEntry("company/alpha", "alpha", dir)], ["company/alpha"]),
      { moduleDir: MODULE_DIR },
    );
    const wire = JSON.parse(JSON.stringify(buildPaperclipSkillsField(result)));
    expect(wire[0].manifest).toEqual(Object.entries(files).sort(([a], [b]) => a.localeCompare(b))
      .map(([path, bytes]) => ({ path, sha256: createHash("sha256").update(bytes).digest("hex") })));
    expect(Object.fromEntries(wire[0].files.map((file: { path: string; base64: string }) =>
      [file.path, Buffer.from(file.base64, "base64")]))).toEqual(files);
    wire[0].files.pop();
    expect(() => factCheckGatewayPaperclipSkills({ skills: wire, expected: result!.expected })).toThrow();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
