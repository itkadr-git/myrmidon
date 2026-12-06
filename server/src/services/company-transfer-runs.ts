import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
import type { Db } from "@myrmidon/db";
import { companies, companyTransferRuns } from "@myrmidon/db";

// Hash PostgreSQL's binary row representation so comparison does not depend
// on the connection's time zone or timestamp formatting. Persist no row data.
export function migrationRowFingerprint(table: string) {
  return sql<string>`encode(sha256(record_send(${sql.identifier(table)})), 'hex')`;
}

export const migrationCompanyFingerprint = migrationRowFingerprint("companies");

// Append only fixed operation/outcome codes, in the transaction that records
// the checkpoint. Never copy exception text, IDs, paths or payloads into it.
const migrationEventCodes = [
  "apply:started",
  "apply:resumed",
  "apply:failed",
  "apply:completed",
  "apply:interrupted",
  "rollback:started",
  "rollback:database_cleaned",
  "rollback:failed",
  "rollback:completed",
  "rollback:interrupted",
  "destination:committed",
  "owner:committed",
  "asset:committed",
  "agent:committed",
  "reporting_link:committed",
  "project:committed",
  "label:committed",
  "issues:committed",
  "skills:committed",
  "routine:committed",
] as const;
type MigrationEventCode = typeof migrationEventCodes[number];

export function appendMigrationEvent(event: MigrationEventCode, ref = sql`${companyTransferRuns.containerRef}`) {
  return sql`${ref} || jsonb_build_object('history',
    coalesce(${companyTransferRuns.containerRef}->'history', '[]'::jsonb) || jsonb_build_array(${event}::text))`;
}

export function readMigrationHistory(ref: Record<string, unknown>) {
  const allowed: ReadonlySet<unknown> = new Set(migrationEventCodes);
  return Array.isArray(ref.history)
    ? ref.history.filter((event): event is MigrationEventCode => allowed.has(event))
    : [];
}

function appendTransferEvent(event: MigrationEventCode) {
  return sql`case when ${companyTransferRuns.containerRef}->>'kind' = 'company_migration'
    then ${appendMigrationEvent(event)} else ${companyTransferRuns.containerRef} end`;
}

// Durable run ledger for chunked company transfers. A run tracks one export
// publish or import apply of a transfer container. Progress is recorded per
// container part (chunk or blob name) as each part finishes processing and
// verification, so an interrupted run — process restart, dropped connection,
// failed part — resumes from the parts it already completed. The transfer
// manifest's content-derived idempotency key ties retries of the same content
// to the same run instead of starting over.
//
// Status machine — every transition site, in one place:
//
//   (insert)                                  -> pending    resumeOrCreate
//   pending|running|failed  --start---------> running
//   pending|running|failed  --claimApply----> applying     exactly one winner of concurrent applies
//   applying                --complete------> completed    terminal; no path ever reopens it
//   applying                --releaseApplyClaim-> failed   guarded on "applying", so a cleanup error
//                                                          after complete() is a no-op release
//   applying                --recoverStrandedApplyingRuns-> failed
//                                                          startup only: in-memory applies died with the process
//   failed|completed        --claimMigrationRollback--> rolling_back
//   rolling_back            --recoverStrandedApplyingRuns-> failed
//   pending|running (idle)  --cancelIfIdle--> cancelled    sweep claim; also guarded on a stale updatedAt
//   pending|running|failed  --cancel--------> cancelled
//   (any)                   --fail----------> failed       unguarded settle; callers use it only on runs
//                                                          they know are open (else releaseApplyClaim)
//
//   failed:    retryable — in the resume lookup and claimable by claimApply.
//   completed: terminal — resumeOrCreate short-circuits with alreadyCompleted.
//   cancelled: terminal and unclaimable — excluded from the resume lookup, so
//              redeclaring the same content after a sweep starts a fresh run.
//   completePart records parts only under pending|running — never onto an
//   applying or terminal run.

export type CompanyTransferDirection = "export" | "import";
export type CompanyTransferRunStatus =
  | "pending"
  | "running"
  | "applying"
  | "rolling_back"
  | "rolled_back"
  | "completed"
  | "failed"
  | "cancelled";

/**
 * Minimal structural view of a transfer manifest's part index: the ledger only
 * ever needs part names and counts, so it stays decoupled from any particular
 * container format. Manifests without this shape (e.g. the chunked zip-upload
 * manifest, which carries its own part list) pass explicit counts to
 * `recordManifest` and track parts by their own names.
 */
export interface CompanyTransferPartsIndex {
  chunks: Array<{ name: string }>;
  blobs: Array<{ name: string }>;
}

function asPartsIndex(manifest: unknown): CompanyTransferPartsIndex | null {
  if (typeof manifest !== "object" || manifest === null) return null;
  const { chunks, blobs } = manifest as { chunks?: unknown; blobs?: unknown };
  const named = (value: unknown): value is Array<{ name: string }> =>
    Array.isArray(value) &&
    value.every(
      (entry) =>
        typeof entry === "object" &&
        entry !== null &&
        typeof (entry as { name?: unknown }).name === "string",
    );
  if (!named(chunks) || !named(blobs)) return null;
  return { chunks, blobs };
}

const RESUMABLE_STATUSES: CompanyTransferRunStatus[] = ["pending", "running", "failed"];
/** Statuses under which container parts may still be recorded as completed. */
const PART_UPLOAD_STATUSES: CompanyTransferRunStatus[] = ["pending", "running"];

export interface CompanyTransferRunRow {
  id: string;
  companyId: string | null;
  direction: CompanyTransferDirection;
  status: CompanyTransferRunStatus;
  actorKey: string;
  containerRef: unknown;
  idempotencyKey: string;
  manifestSha256: string | null;
  manifest: unknown;
  chunkCount: number;
  blobCount: number;
  completedParts: string[];
  error: string | null;
  startedAt: Date | null;
  finishedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ResumeOrCreateTransferRunInput {
  direction: CompanyTransferDirection;
  actorKey: string;
  idempotencyKey: string;
  /** Credential-free container location descriptor. Never put secrets here. */
  containerRef: unknown;
  companyId?: string | null;
  /** A confirmed migration apply can start a new attempt after verified rollback. */
  retryAfterMigrationRollback?: boolean;
}

export interface ResumeOrCreateTransferRunResult {
  run: CompanyTransferRunRow;
  /** True when an existing run for the same content was picked up. */
  resumed: boolean;
  /** True when that existing run already finished — the caller can short-circuit. */
  alreadyCompleted: boolean;
}

function rowFromRecord(record: typeof companyTransferRuns.$inferSelect): CompanyTransferRunRow {
  return {
    ...record,
    direction: record.direction as CompanyTransferDirection,
    status: record.status as CompanyTransferRunStatus,
    manifest: record.manifest ?? null,
    completedParts: Array.isArray(record.completedParts) ? (record.completedParts as string[]) : [],
  };
}

async function getRun(db: Db, runId: string): Promise<CompanyTransferRunRow | null> {
  const [record] = await db
    .select()
    .from(companyTransferRuns)
    .where(eq(companyTransferRuns.id, runId))
    .limit(1);
  return record ? rowFromRecord(record) : null;
}

export type MigrationManagedDirectory =
  | { kind: "agent_instructions"; agentId: string }
  | { kind: "company_skills" };

const migrationUuidPattern = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const migrationUuid = new RegExp(`^${migrationUuidPattern}$`);
const migrationObjectKey = new RegExp(
  `^${migrationUuidPattern}/(?:assets/(?:companies|general)|issues/${migrationUuidPattern})/[0-9]{4}/[0-9]{2}/[0-9]{2}/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}-file$`,
);

export function parseMigrationResource(companyId: string, part: string):
  | { kind: "object"; objectKey: string }
  | MigrationManagedDirectory
  | { kind: "managed_file"; directory: MigrationManagedDirectory; relativePath: string; sha256: string; identity: string; stagingId: string }
  | null {
  if (!migrationUuid.test(companyId) || !part.startsWith(`${companyId}/`)) return null;
  const relative = part.slice(companyId.length + 1);
  if (relative.startsWith("managed-file/")) {
    const [root, sha256, identity, stagingId, encoded, extra] = relative.slice("managed-file/".length).split("/");
    if (extra !== undefined || !root || !sha256 || !/^[a-f0-9]{64}$/.test(sha256) || !identity || !/^\d+:\d+$/.test(identity) || !stagingId || !migrationUuid.test(stagingId) || !encoded || !/^[\w-]+$/.test(encoded)) return null;
    const relativePath = Buffer.from(encoded, "base64url").toString("utf8");
    if (Buffer.from(relativePath).toString("base64url") !== encoded || relativePath.split("/").some((segment) => !segment || segment === "." || segment === ".." || /[\u0000\\:]/.test(segment))) return null;
    const directory = root === "skills" ? { kind: "company_skills" as const }
      : migrationUuid.test(root) ? { kind: "agent_instructions" as const, agentId: root } : null;
    return directory && { kind: "managed_file", directory, relativePath, sha256, identity, stagingId };
  }
  if (relative === "managed/skills") return { kind: "company_skills" };
  const agentId = relative.startsWith("managed/instructions/") ? relative.slice("managed/instructions/".length) : "";
  if (migrationUuid.test(agentId)) return { kind: "agent_instructions", agentId };
  if (!migrationObjectKey.test(part)) return null;
  const dateText = part.split("/").slice(-4, -1).join("-");
  const date = new Date(`${dateText}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === dateText
    ? { kind: "object", objectKey: part }
    : null;
}

async function reserveMigrationResource(db: Db, runId: string, companyId: string, part: string, sha256?: string): Promise<void> {
  const partJson = JSON.stringify([part]);
  const updated = await db.update(companyTransferRuns).set({
    ...(sha256 ? { containerRef: sql`${companyTransferRuns.containerRef} || jsonb_build_object('storageDigests', coalesce(${companyTransferRuns.containerRef}->'storageDigests', '{}'::jsonb) || ${JSON.stringify({ [part]: sha256 })}::jsonb)` } : {}),
    completedParts: sql`case when ${companyTransferRuns.completedParts} @> ${partJson}::jsonb then ${companyTransferRuns.completedParts} else ${companyTransferRuns.completedParts} || ${partJson}::jsonb end`,
    updatedAt: new Date(),
  }).where(and(
    eq(companyTransferRuns.id, runId),
    eq(companyTransferRuns.companyId, companyId),
    eq(companyTransferRuns.direction, "import"),
    eq(companyTransferRuns.status, "applying"),
    sql`${companyTransferRuns.containerRef}->>'kind' = 'company_migration'`,
    sql`${companyTransferRuns.containerRef}->>'destinationClaimed' = 'true'`,
    sql`nullif(${companyTransferRuns.containerRef}->>'sourceCompanyId', '') is not null`,
    sql`${companyTransferRuns.containerRef}->>'sourceCompanyId' <> ${companyId}`,
    sql`${companyTransferRuns.containerRef}->>'destinationCompanyId' = ${companyId}`,
    sha256 ? sql`coalesce(${companyTransferRuns.containerRef}->'storageDigests'->>${part}, ${sha256}) = ${sha256}` : undefined,
  )).returning({ id: companyTransferRuns.id });
  if (updated.length !== 1) throw new Error("Migration resource reservation rejected");
}

// Older rollback runs may already have removed their destination. New runs
// require the archival marker committed together with the database cleanup.
const migrationDatabaseCleanupComplete = sql`(
  (${companyTransferRuns.companyId} is null and not exists (
    select 1 from ${companies} where ${companies.id}::text = ${companyTransferRuns.containerRef}->>'destinationCompanyId'
  )) or (
    ${companyTransferRuns.companyId}::text = ${companyTransferRuns.containerRef}->>'destinationCompanyId'
    and ${companyTransferRuns.containerRef}->>'destinationArchived' = 'true'
    and exists (select 1 from ${companies} where ${companies.id} = ${companyTransferRuns.companyId} and ${companies.status} = 'archived')
  )
)`;

export const companyTransferRunService = {
  // This rechecks only the company row, not the child rows verified when
  // claiming the checkpoint. The atomic issue batch advances the company counter.
  async matchesMigrationCompanyCheckpoint(db: Db, runId: string, sourceCompanyId: string, companyId: string): Promise<boolean> {
    const [row] = await db.select({ id: companies.id })
      .from(companies)
      .innerJoin(companyTransferRuns, eq(companies.id, companyTransferRuns.companyId))
      .where(and(
        eq(companyTransferRuns.id, runId),
        eq(companies.id, companyId),
        eq(companyTransferRuns.direction, "import"),
        eq(companyTransferRuns.actorKey, `company_migration:${sourceCompanyId}`),
        sql`${companyTransferRuns.containerRef}->>'kind' = 'company_migration'`,
        sql`nullif(${companyTransferRuns.containerRef}->>'sourceCompanyId', '') = ${sourceCompanyId}`,
        sql`${companyTransferRuns.containerRef}->>'destinationClaimed' = 'true'`,
        sql`${companyTransferRuns.containerRef}->>'destinationCompanyId' = ${companies.id}::text`,
        sql`${companies.id}::text <> ${sourceCompanyId}`,
        sql`(case when ${companyTransferRuns.containerRef} ? 'issueProvenance'
          then ${companyTransferRuns.containerRef}->'issueProvenance'->>'companyFingerprint'
          else ${companyTransferRuns.containerRef}->>'initialCompanyFingerprint'
        end) = ${migrationCompanyFingerprint}`,
      ));
    return row !== undefined;
  },

  getRun,

  async getRunForActor(db: Db, runId: string, actorKey: string): Promise<CompanyTransferRunRow | null> {
    const run = await getRun(db, runId);
    return run && run.actorKey === actorKey ? run : null;
  },

  // Migration identity is scoped to the source, not the operator retrying it.
  async resumeOrCreateMigration(db: Db, sourceCompanyId: string, idempotencyKey: string, options?: { retryAfterRollback: boolean }): Promise<ResumeOrCreateTransferRunResult> {
    const actorKey = `company_migration:${sourceCompanyId}`;
    return companyTransferRunService.resumeOrCreate(db, {
      direction: "import",
      actorKey,
      idempotencyKey,
      containerRef: { kind: "company_migration", sourceCompanyId },
      retryAfterMigrationRollback: options?.retryAfterRollback,
    });
  },

  /**
   * Find the actor's run for this exact content (same idempotency key and
   * direction) or create a fresh one. A completed prior run is returned with
   * `alreadyCompleted` so the caller can skip the apply outright; a pending,
   * running, failed, or mid-apply prior run is resumed with its part progress
   * intact (an "applying" run resumes so a concurrent re-declaration never
   * spawns a duplicate, but `start` leaves it alone until the apply settles).
   */
  async resumeOrCreate(db: Db, input: ResumeOrCreateTransferRunInput): Promise<ResumeOrCreateTransferRunResult> {
    return db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      // No unique index backs the (actor, direction, content key) lookup, so
      // two concurrent identical declarations could both miss the lookup and
      // both insert. Serialize them with a transaction-scoped advisory lock
      // on the key: the second caller waits here until the first commits and
      // then resumes the first caller's row.
      const lockKey = `${input.actorKey}|${input.direction}|${input.idempotencyKey}`;
      await txDb.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
      const matches = await txDb
        .select()
        .from(companyTransferRuns)
        .where(
          and(
            eq(companyTransferRuns.idempotencyKey, input.idempotencyKey),
            eq(companyTransferRuns.direction, input.direction),
            eq(companyTransferRuns.actorKey, input.actorKey),
            inArray(companyTransferRuns.status, [...RESUMABLE_STATUSES, "applying", "rolling_back", "rolled_back", "completed"]),
          ),
        )
        // A new attempt must win even when its timestamp ties the rolled-back attempt.
        .orderBy(input.retryAfterMigrationRollback ? sql`case when ${companyTransferRuns.status} = 'rolled_back' then 1 else 0 end` : desc(companyTransferRuns.createdAt), desc(companyTransferRuns.createdAt))
        .limit(1);
      const existing = matches[0] ? rowFromRecord(matches[0]) : null;
      if (existing && !(existing.status === "rolled_back" && input.retryAfterMigrationRollback)) {
        return { run: existing, resumed: true, alreadyCompleted: existing.status === "completed" };
      }
      const [created] = await txDb
        .insert(companyTransferRuns)
        .values({
          direction: input.direction,
          actorKey: input.actorKey,
          idempotencyKey: input.idempotencyKey,
          containerRef: input.containerRef,
          companyId: input.companyId ?? null,
        })
        .returning();
      return { run: rowFromRecord(created!), resumed: false, alreadyCompleted: false };
    });
  },

  /**
   * Persist the parsed manifest so resume can re-verify parts without
   * refetching it. Counts default to the manifest's chunk/blob index when it
   * has one; manifests with a different part layout pass them explicitly.
   */
  async recordManifest(
    db: Db,
    runId: string,
    manifest: unknown,
    manifestSha256: string,
    counts?: { chunkCount: number; blobCount: number },
  ): Promise<void> {
    const index = asPartsIndex(manifest);
    const chunkCount = counts?.chunkCount ?? index?.chunks.length ?? 0;
    const blobCount = counts?.blobCount ?? index?.blobs.length ?? 0;
    await db
      .update(companyTransferRuns)
      .set({
        manifest,
        manifestSha256,
        chunkCount,
        blobCount,
        updatedAt: new Date(),
      })
      .where(and(
        eq(companyTransferRuns.id, runId),
        // Migration journals must never persist source manifests or their values.
        sql`coalesce(${companyTransferRuns.containerRef}->>'kind', '') <> 'company_migration'`,
      ));
  },

  /**
   * Atomically claim a run for apply. The apply itself is not idempotent, so
   * of any overlapping apply attempts exactly one caller gets `true` here —
   * a single guarded UPDATE moves the run to "applying" only while it is
   * still open (pending/running/failed). The winner settles the claim with
   * `complete` on success or `releaseApplyClaim`/`fail` on error (which makes
   * the run retryable again); every concurrent loser gets `false` and must
   * not run the apply.
   */
  async claimApply(db: Db, runId: string): Promise<boolean> {
    const claimed = await db
      .update(companyTransferRuns)
      .set({ containerRef: appendTransferEvent("apply:started"), status: "applying", error: null, updatedAt: new Date() })
      .where(
        and(
          eq(companyTransferRuns.id, runId),
          inArray(companyTransferRuns.status, RESUMABLE_STATUSES),
          // A migration with a claimed destination may have made partial writes.
          // Recovery must inspect/roll it back rather than replay the importer.
          sql`not (coalesce(${companyTransferRuns.containerRef}->>'kind' = 'company_migration', false) and (${companyTransferRuns.companyId} is not null or coalesce(${companyTransferRuns.containerRef}->>'destinationClaimed' = 'true', false)))`,
        ),
      )
      .returning({ id: companyTransferRuns.id });
    return claimed.length > 0;
  },

  // A rollback claim is durable: retries must find this same run while cleanup
  // is in flight, and startup recovery makes an interrupted claim retryable.
  async claimMigrationRollback(
    db: Pick<Db, "update">,
    runId: string,
    sourceCompanyId: string,
    options?: { cleanedDestinationId: string },
  ): Promise<boolean> {
    const claimed = await db.update(companyTransferRuns)
      .set({ containerRef: appendTransferEvent("rollback:started"), status: "rolling_back", updatedAt: new Date() })
      .where(and(
        eq(companyTransferRuns.id, runId),
        eq(companyTransferRuns.direction, "import"),
        inArray(companyTransferRuns.status, ["failed", "completed"]),
        sql`${companyTransferRuns.containerRef}->>'kind' = 'company_migration'`,
        sql`${companyTransferRuns.containerRef}->>'sourceCompanyId' = ${sourceCompanyId}`,
        sql`nullif(${companyTransferRuns.containerRef}->>'sourceCompanyId', '') is not null`,
        sql`${companyTransferRuns.containerRef}->>'destinationClaimed' = 'true'`,
        sql`${companyTransferRuns.containerRef}->>'destinationCompanyId' is not null`,
        // Never let corrupted provenance authorize deleting the source company.
        sql`${companyTransferRuns.containerRef}->>'destinationCompanyId' <> ${sourceCompanyId}`,
        // A cleared foreign key is valid only after the owned company is gone.
        sql`(${companyTransferRuns.companyId}::text = ${companyTransferRuns.containerRef}->>'destinationCompanyId' or (${companyTransferRuns.companyId} is null and not exists (select 1 from ${companies} where ${companies.id}::text = ${companyTransferRuns.containerRef}->>'destinationCompanyId')))`,
        options ? and(
          sql`${companyTransferRuns.containerRef}->>'destinationCompanyId' = ${options.cleanedDestinationId}`,
          migrationDatabaseCleanupComplete,
        ) : undefined,
      ))
      .returning({ id: companyTransferRuns.id });
    return claimed.length === 1;
  },

  // Called inside the same transaction as provenance verification and archival.
  async markMigrationDatabaseCleanupComplete(db: Pick<Db, "update">, runId: string, companyId: string): Promise<boolean> {
    const updated = await db.update(companyTransferRuns).set({
      containerRef: appendMigrationEvent("rollback:database_cleaned", sql`${companyTransferRuns.containerRef} || '{"destinationArchived":true}'::jsonb`),
      updatedAt: new Date(),
    }).where(and(
      eq(companyTransferRuns.id, runId), eq(companyTransferRuns.companyId, companyId),
      eq(companyTransferRuns.direction, "import"), eq(companyTransferRuns.status, "rolling_back"),
      sql`${companyTransferRuns.containerRef}->>'kind' = 'company_migration'`,
      sql`${companyTransferRuns.containerRef}->>'destinationCompanyId' = ${companyId}`,
      sql`exists (select 1 from ${companies} where ${companies.id} = ${companyId} and ${companies.status} = 'archived')`,
    )).returning({ id: companyTransferRuns.id });
    return updated.length === 1;
  },

  // A failed cleanup remains discoverable and can be retried after the cause
  // is resolved. Never persist the storage provider's potentially sensitive error.
  async releaseMigrationRollbackClaim(db: Db, runId: string, _error: string): Promise<boolean> {
    const released = await db.update(companyTransferRuns)
      .set({ containerRef: appendTransferEvent("rollback:failed"), status: "failed", error: "migration rollback failed; retry recovery", finishedAt: new Date(), updatedAt: new Date() })
      .where(and(
        eq(companyTransferRuns.id, runId),
        eq(companyTransferRuns.direction, "import"),
        eq(companyTransferRuns.status, "rolling_back"),
        sql`${companyTransferRuns.containerRef}->>'kind' = 'company_migration'`,
      ))
      .returning({ id: companyTransferRuns.id });
    return released.length === 1;
  },

  async finishMigrationRollback(db: Db, runId: string): Promise<boolean> {
    const finished = await db.update(companyTransferRuns)
      .set({ containerRef: appendTransferEvent("rollback:completed"), status: "rolled_back", error: null, finishedAt: new Date(), updatedAt: new Date() })
      .where(and(
        eq(companyTransferRuns.id, runId),
        eq(companyTransferRuns.direction, "import"),
        eq(companyTransferRuns.status, "rolling_back"),
        sql`${companyTransferRuns.containerRef}->>'kind' = 'company_migration'`,
        // Revalidate ownership at settlement; the earlier claim is not enough.
        sql`${companyTransferRuns.containerRef}->>'destinationClaimed' = 'true'`,
        sql`nullif(${companyTransferRuns.containerRef}->>'sourceCompanyId', '') is not null`,
        sql`${companyTransferRuns.containerRef}->>'destinationCompanyId' <> ${companyTransferRuns.containerRef}->>'sourceCompanyId'`,
        // Database cleanup and every reserved storage deletion must finish first.
        migrationDatabaseCleanupComplete,
        sql`jsonb_array_length(${companyTransferRuns.completedParts}) = 0`,
      ))
      .returning({ id: companyTransferRuns.id });
    return finished.length === 1;
  },

  async start(db: Db, runId: string): Promise<void> {
    await db
      .update(companyTransferRuns)
      .set({ status: "running", error: null, startedAt: new Date(), finishedAt: null, updatedAt: new Date() })
      .where(
        and(
          eq(companyTransferRuns.id, runId),
          inArray(companyTransferRuns.status, RESUMABLE_STATUSES),
          // Do not erase the failure evidence for a partially applied migration.
          sql`not (coalesce(${companyTransferRuns.containerRef}->>'kind' = 'company_migration', false) and (${companyTransferRuns.companyId} is not null or coalesce(${companyTransferRuns.containerRef}->>'destinationClaimed' = 'true', false)))`,
        ),
      );
  },

  async attachCompany(db: Db, runId: string, companyId: string): Promise<void> {
    // Only atomic company creation may establish migration ownership; this
    // helper may confirm that association but cannot claim an existing company.
    const updated = await db
      .update(companyTransferRuns)
      .set({ companyId, updatedAt: new Date() })
      .where(and(
        eq(companyTransferRuns.id, runId),
        sql`(coalesce(${companyTransferRuns.containerRef}->>'kind', '') <> 'company_migration' or ${companyTransferRuns.companyId} = ${companyId})`,
      ))
      .returning({ id: companyTransferRuns.id });
    if (updated.length !== 1) throw new Error("Transfer run destination provenance is immutable");
  },

  /**
   * Record one finished container part. Appends atomically in SQL and is
   * idempotent: re-completing an already recorded part leaves the ledger
   * unchanged, so a retried part never double-counts. Only open runs
   * (pending/running) accept parts; when the run has meanwhile gone terminal
   * (e.g. the abandoned-spool sweep cancelled it) or is mid-apply, nothing is
   * recorded and `false` comes back so the caller can discard the part.
   */
  async completePart(db: Db, runId: string, partName: string): Promise<boolean> {
    const partJson = JSON.stringify([partName]);
    const updated = await db
      .update(companyTransferRuns)
      .set({
        completedParts: sql`case when ${companyTransferRuns.completedParts} @> ${partJson}::jsonb then ${companyTransferRuns.completedParts} else ${companyTransferRuns.completedParts} || ${partJson}::jsonb end`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(companyTransferRuns.id, runId),
          inArray(companyTransferRuns.status, PART_UPLOAD_STATUSES),
          // Migration runs do not upload parts; names can contain sensitive data.
          sql`coalesce(${companyTransferRuns.containerRef}->>'kind', '') <> 'company_migration'`,
        ),
      )
      .returning({ id: companyTransferRuns.id });
    return updated.length > 0;
  },

  // Persist the generated key before writing bytes, so even an interrupted
  // put can later be cleaned up. Only the owning active migration may append.
  async reserveMigrationObject(db: Db, runId: string, companyId: string, objectKey: string, sha256: string): Promise<void> {
    if (parseMigrationResource(companyId, objectKey)?.kind !== "object" || !/^[a-f0-9]{64}$/.test(sha256)) {
      throw new Error("Invalid migration object reservation");
    }
    await reserveMigrationResource(db, runId, companyId, objectKey, sha256);
  },

  async reserveMigrationManagedDirectory(db: Db, runId: string, companyId: string, directory: MigrationManagedDirectory): Promise<void> {
    const part = directory.kind === "agent_instructions"
      ? `${companyId}/managed/instructions/${directory.agentId}`
      : `${companyId}/managed/skills`;
    if (parseMigrationResource(companyId, part)?.kind !== directory.kind) {
      throw new Error("Invalid migration managed directory");
    }
    await reserveMigrationResource(db, runId, companyId, part);
  },

  async reserveMigrationManagedFile(db: Db, runId: string, companyId: string, directory: MigrationManagedDirectory, relativePath: string, sha256: string, identity: string, stagingId: string): Promise<void> {
    const root = directory.kind === "company_skills" ? "skills" : directory.agentId;
    const part = `${companyId}/managed-file/${root}/${sha256}/${identity}/${stagingId}/${Buffer.from(relativePath).toString("base64url")}`;
    if (parseMigrationResource(companyId, part)?.kind !== "managed_file") throw new Error("Invalid migration managed file");
    await reserveMigrationResource(db, runId, companyId, part);
  },

  // Commit only after the provider confirms deletion; a crash before commit
  // leaves the reservation available for an idempotent retry.
  async acknowledgeMigrationObjectDeletion(
    db: Pick<Db, "update">,
    runId: string,
    companyId: string,
    objectKey: string,
  ): Promise<boolean> {
    const updated = await db.update(companyTransferRuns).set({
      completedParts: sql`${companyTransferRuns.completedParts} - ${objectKey}`,
      updatedAt: new Date(),
    }).where(and(
      eq(companyTransferRuns.id, runId),
      eq(companyTransferRuns.direction, "import"),
      eq(companyTransferRuns.status, "rolling_back"),
      sql`${companyTransferRuns.containerRef}->>'kind' = 'company_migration'`,
      sql`${companyTransferRuns.containerRef}->>'destinationClaimed' = 'true'`,
      sql`nullif(${companyTransferRuns.containerRef}->>'sourceCompanyId', '') is not null`,
      sql`${companyTransferRuns.containerRef}->>'destinationCompanyId' <> ${companyTransferRuns.containerRef}->>'sourceCompanyId'`,
      sql`${companyTransferRuns.containerRef}->>'destinationCompanyId' = ${companyId}`,
      migrationDatabaseCleanupComplete,
      sql`${companyTransferRuns.completedParts} @> ${JSON.stringify([objectKey])}::jsonb`,
    )).returning({ id: companyTransferRuns.id });
    return updated.length === 1;
  },

  /** Container part names the run still has to process, in manifest order. */
  remainingParts(run: CompanyTransferRunRow, manifest: CompanyTransferPartsIndex): string[] {
    const completed = new Set(run.completedParts);
    const remaining: string[] = [];
    for (const chunk of manifest.chunks) {
      if (!completed.has(chunk.name)) remaining.push(chunk.name);
    }
    for (const blob of manifest.blobs) {
      if (!completed.has(blob.name)) remaining.push(blob.name);
    }
    return remaining;
  },

  async complete(db: Db, runId: string): Promise<boolean> {
    const completed = await db
      .update(companyTransferRuns)
      .set({ containerRef: appendTransferEvent("apply:completed"), status: "completed", error: null, finishedAt: new Date(), updatedAt: new Date() })
      .where(and(
        eq(companyTransferRuns.id, runId),
        // A completed migration must retain the same atomically claimed destination.
        sql`(coalesce(${companyTransferRuns.containerRef}->>'kind', '') <> 'company_migration' or (${companyTransferRuns.status} = 'applying' and ${companyTransferRuns.companyId} is not null and ${companyTransferRuns.containerRef}->>'destinationClaimed' = 'true' and ${companyTransferRuns.companyId}::text = ${companyTransferRuns.containerRef}->>'destinationCompanyId' and nullif(${companyTransferRuns.containerRef}->>'sourceCompanyId', '') is not null and ${companyTransferRuns.containerRef}->>'sourceCompanyId' <> ${companyTransferRuns.containerRef}->>'destinationCompanyId'))`,
      )).returning({ id: companyTransferRuns.id });
    return completed.length === 1;
  },

  /**
   * Atomically claim an abandoned open run: cancel it only while it is still
   * open (pending/running) AND saw no activity since `idleSince` — one
   * guarded UPDATE, so any concurrent part upload or resume that bumped
   * `updatedAt` makes the guard miss and `false` comes back. Callers must
   * only touch the run's spooled data after a `true` claim.
   *
   * The terminal state is "cancelled", not "failed", precisely because failed
   * runs stay claimable: a failed sweep target could be claimed by an apply
   * and assembled while its spool is being deleted underneath it. A cancelled
   * run is unclaimable the instant this UPDATE commits — before any
   * filesystem deletion — and `resumeOrCreate` ignores it, so redeclaring the
   * same content afterwards starts a fresh run.
   */
  async cancelIfIdle(db: Db, runId: string, idleSince: Date, error: string): Promise<boolean> {
    const claimed = await db
      .update(companyTransferRuns)
      .set({
        status: "cancelled",
        error: sql`case when coalesce(${companyTransferRuns.containerRef}->>'kind', '') = 'company_migration' then 'migration cancelled after inactivity' else ${error} end`,
        finishedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(companyTransferRuns.id, runId),
          inArray(companyTransferRuns.status, PART_UPLOAD_STATUSES),
          lt(companyTransferRuns.updatedAt, idleSince),
          // An owned destination must remain discoverable for recovery.
          sql`not (coalesce(${companyTransferRuns.containerRef}->>'kind' = 'company_migration', false) and (${companyTransferRuns.companyId} is not null or coalesce(${companyTransferRuns.containerRef}->>'destinationClaimed' = 'true', false)))`,
        ),
      )
      .returning({ id: companyTransferRuns.id });
    return claimed.length > 0;
  },

  /**
   * Release a held apply claim into "failed". Guarded on "applying", unlike
   * `fail`: catch-all error paths around an apply cannot know whether the run
   * already settled (a cleanup error thrown after `complete` reaches the same
   * catch as a real apply failure), and an unguarded fail there would flip a
   * completed run back to claimable and invite a duplicate import. When the
   * run already settled this is a no-op and returns false.
   */
  async releaseApplyClaim(db: Db, runId: string, error: string): Promise<boolean> {
    const released = await db
      .update(companyTransferRuns)
      .set({
        status: "failed",
        containerRef: appendTransferEvent("apply:failed"),
        // Migration failures may originate in adapters or secret-bearing input;
        // keep the durable ledger diagnostic-free while retaining legacy details
        // for ordinary chunked imports.
        error: sql`case when coalesce(${companyTransferRuns.containerRef}->>'kind', '') = 'company_migration' then 'migration apply failed; inspect migration status and rollback provenance' else ${error} end`,
        finishedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(and(eq(companyTransferRuns.id, runId), eq(companyTransferRuns.status, "applying")))
      .returning({ id: companyTransferRuns.id });
    return released.length > 0;
  },

  /**
   * Fail every run stranded in "applying" or migration "rolling_back" by a dead process. Apply jobs run
   * in-memory in this single server process, so at boot any run still
   * "applying" belongs to an apply that died without settling its claim and
   * would otherwise 409 every retry forever. Failing it makes it claimable
   * again with its spooled parts intact. Startup only — running this while
   * applies may be live (e.g. from a periodic sweep) would kill them.
   */
  async recoverStrandedApplyingRuns(db: Db): Promise<string[]> {
    const recovered = await db
      .update(companyTransferRuns)
      .set({
        status: "failed",
        containerRef: sql`case when ${companyTransferRuns.status} = 'rolling_back'
          then ${appendMigrationEvent("rollback:interrupted")} else ${appendTransferEvent("apply:interrupted")} end`,
        error: "apply interrupted by a restart — verify whether the import completed before retrying",
        finishedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(sql`(${companyTransferRuns.status} = 'applying' or (${companyTransferRuns.status} = 'rolling_back' and ${companyTransferRuns.containerRef}->>'kind' = 'company_migration'))`)
      .returning({ id: companyTransferRuns.id });
    return recovered.map((row) => row.id);
  },

  async fail(db: Db, runId: string, error: string): Promise<void> {
    await db
      .update(companyTransferRuns)
      .set({
        status: "failed",
        error: sql`case when coalesce(${companyTransferRuns.containerRef}->>'kind', '') = 'company_migration' then 'migration failed; inspect migration status and rollback provenance' else ${error} end`,
        finishedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(and(
        eq(companyTransferRuns.id, runId),
        // Only the guarded releaseApplyClaim may settle an active migration.
        // A stale failure must not reopen a completed or cancelled migration.
        sql`(coalesce(${companyTransferRuns.containerRef}->>'kind', '') <> 'company_migration' or ${companyTransferRuns.status} not in ('applying', 'rolling_back', 'rolled_back', 'completed', 'cancelled'))`,
      ));
  },

  async cancel(db: Db, runId: string): Promise<void> {
    await db
      .update(companyTransferRuns)
      .set({ status: "cancelled", finishedAt: new Date(), updatedAt: new Date() })
      .where(and(
        eq(companyTransferRuns.id, runId),
        inArray(companyTransferRuns.status, RESUMABLE_STATUSES),
        // Keep a partially applied migration discoverable until recovery.
        sql`not (coalesce(${companyTransferRuns.containerRef}->>'kind' = 'company_migration', false) and (${companyTransferRuns.companyId} is not null or coalesce(${companyTransferRuns.containerRef}->>'destinationClaimed' = 'true', false)))`,
      ));
  },
};
