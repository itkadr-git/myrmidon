import { randomUUID } from "node:crypto";
import os from "node:os";
import { describe, expect, it } from "vitest";
import { runChildProcess } from "./server-utils.js";

describe("runChildProcess stdin errors", () => {
  it("handles EPIPE when the command exits before consuming a large stdin", async () => {
    const result = await runChildProcess(
      `stdin-epipe-${randomUUID()}`,
      process.execPath,
      ["-e", "process.exit(0)"],
      {
        cwd: os.tmpdir(),
        env: {},
        timeoutSec: 5,
        graceSec: 1,
        onLog: async () => {},
        stdin: "x".repeat(16 * 1024 * 1024),
      },
    );
    expect(result.exitCode).toBe(0);
  });
});
