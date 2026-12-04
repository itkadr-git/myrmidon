import { randomUUID } from "node:crypto";
import os from "node:os";
import { describe, expect, it } from "vitest";
import { runChildProcess, runningProcesses } from "./server-utils.js";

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
  it("rejects with the original error when stdin fails with non-EPIPE", async () => {
    const runId = `stdin-eio-${randomUUID()}`;
    const pending = runChildProcess(
      runId,
      process.execPath,
      ["-e", "process.stdin.resume(); setInterval(() => {}, 1000)"],
      {
        cwd: os.tmpdir(),
        env: {},
        timeoutSec: 5,
        graceSec: 1,
        onLog: async () => {},
        stdin: "initial-input",
      },
    );
    let running;
    const deadline = Date.now() + 2_000;
    while (!running && Date.now() < deadline) {
      running = runningProcesses.get(runId);
      if (!running) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(running).toBeDefined();
    try {
      const error = Object.assign(new Error("EIO marker"), { code: "EIO" });
      running?.child.stdin?.emit("error", error);
      await expect(pending).rejects.toThrow("Failed to write command stdin: EIO marker");
    } finally {
      running?.child.kill("SIGKILL");
      await pending.catch(() => undefined);
      runningProcesses.delete(runId);
    }
  });

});
