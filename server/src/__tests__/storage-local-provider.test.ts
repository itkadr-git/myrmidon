import { afterEach, describe, expect, it } from "vitest";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createStorageService } from "../storage/service.js";

async function readStreamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

describe("local disk storage provider", () => {
  const tempRoots: string[] = [];

  afterEach(async () => {
    await Promise.all(tempRoots.map((root) => fs.rm(root, { recursive: true, force: true })));
    tempRoots.length = 0;
  });

  it("round-trips bytes through storage service", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-storage-"));
    tempRoots.push(root);

    const service = createStorageService(createLocalDiskStorageProvider(root));
    const content = Buffer.from("hello image bytes", "utf8");
    const stored = await service.putFile({
      companyId: "company-1",
      namespace: "issues/issue-1",
      originalFilename: "demo.png",
      contentType: "image/png",
      body: content,
    });

    const fetched = await service.getObject("company-1", stored.objectKey);
    const fetchedBody = await readStreamToBuffer(fetched.stream);

    expect(fetchedBody.toString("utf8")).toBe("hello image bytes");
    expect(stored.sha256).toHaveLength(64);
  });

  it("records the generated key before writing and stops if reservation fails", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-storage-"));
    tempRoots.push(root);
    const service = createStorageService(createLocalDiskStorageProvider(root));
    let reservedKey = "";
    const input = {
      companyId: "company-1",
      namespace: "migration",
      originalFilename: "demo.txt",
      contentType: "text/plain",
      body: Buffer.from("content"),
    };

    await expect(service.putFile({ ...input, beforeWrite: async (key) => {
      reservedKey = key;
      throw new Error("reservation failed");
    } })).rejects.toThrow("reservation failed");
    expect(reservedKey).toMatch(/^company-1\/migration\//);
    expect(reservedKey).not.toContain("demo");
    expect((await service.headObject("company-1", reservedKey)).exists).toBe(false);

    const stored = await service.putFile({ ...input, beforeWrite: async (key) => {
      reservedKey = key;
      expect((await service.headObject("company-1", key)).exists).toBe(false);
    } });
    expect(stored.objectKey).toBe(reservedKey);
    expect((await service.headObject("company-1", reservedKey)).exists).toBe(true);
  });

  it("keeps interrupted reserved writes private and recovers them using the reserved key", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-storage-"));
    tempRoots.push(root);
    const provider = createLocalDiskStorageProvider(root);
    const objectKey = "company-1/assets/reserved";
    const interrupted = Readable.from((async function* () {
      yield Buffer.from("partial");
      throw new Error("interrupted write");
    })());
    await expect(provider.putObject({
      objectKey, body: interrupted, contentLength: 100,
      contentType: "application/octet-stream", reservedForRecovery: true,
    })).rejects.toThrow("interrupted write");
    expect((await provider.headObject({ objectKey })).exists).toBe(false);
    expect(await fs.readdir(path.join(root, "company-1", "assets"))).toEqual([".migration-reserved"]);
    await provider.deleteObject({ objectKey, ifMatch: createHash("sha256").update(Buffer.alloc(100)).digest("hex") });
    expect(await fs.readdir(path.join(root, "company-1", "assets"))).toEqual([]);
  });

  it("streams only requested byte ranges", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-storage-"));
    tempRoots.push(root);

    const service = createStorageService(createLocalDiskStorageProvider(root));
    const stored = await service.putFile({
      companyId: "company-1",
      namespace: "issues/issue-1",
      originalFilename: "demo.mp4",
      contentType: "video/mp4",
      body: Buffer.from("0123456789", "utf8"),
    });

    const fetched = await service.getObject("company-1", stored.objectKey, { range: { start: 2, end: 5 } });
    const fetchedBody = await readStreamToBuffer(fetched.stream);

    expect(fetchedBody.toString("utf8")).toBe("2345");
    expect(fetched.contentLength).toBe(4);
  });

  it("blocks cross-company object access", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-storage-"));
    tempRoots.push(root);

    const service = createStorageService(createLocalDiskStorageProvider(root));
    const stored = await service.putFile({
      companyId: "company-a",
      namespace: "issues/issue-1",
      originalFilename: "demo.png",
      contentType: "image/png",
      body: Buffer.from("hello", "utf8"),
    });

    await expect(service.getObject("company-b", stored.objectKey)).rejects.toMatchObject({ status: 403 });
  });

  it("reports storage deletion failures instead of treating them as missing objects", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-storage-"));
    tempRoots.push(root);
    await fs.mkdir(path.join(root, "company-1", "not-a-file"), { recursive: true });

    const service = createStorageService(createLocalDiskStorageProvider(root));
    await expect(service.deleteObject("company-1", "company-1/not-a-file"))
      .rejects.toMatchObject({ code: "EISDIR" });
  });

  it("delete is idempotent", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-storage-"));
    tempRoots.push(root);

    const service = createStorageService(createLocalDiskStorageProvider(root));
    const stored = await service.putFile({
      companyId: "company-1",
      namespace: "issues/issue-1",
      originalFilename: "demo.png",
      contentType: "image/png",
      body: Buffer.from("hello", "utf8"),
    });

    await service.deleteObject("company-1", stored.objectKey);
    await service.deleteObject("company-1", stored.objectKey);
    await expect(service.getObject("company-1", stored.objectKey)).rejects.toMatchObject({ status: 404 });
  });
});
