import { createHash } from "node:crypto";
import type { CompanyPortabilityExport } from "@myrmidon/shared";
import type { Db } from "@myrmidon/db";
import { activityLog, agents, assets, companies, companyLogos, companyMemberships, companySecretBindings, companySkills, companyTransferRuns, documentRevisions, documents, folders, issueAttachments, issueComments, issueDocuments, issueInboxArchives, issueLabels, issueRelations, issues, issueWorkProducts, labels, principalPermissionGrants, projects, projectWorkspaces, routineDocuments, routineRevisions, routines, routineTriggers, userSecretDeclarations } from "@myrmidon/db";
import { and, eq, getTableColumns, getTableName, inArray, sql } from "drizzle-orm";
import { HttpError, conflict, notFound, unprocessable } from "../errors.js";
import { matchesJournaledMigrationRows, archiveJournaledMigrationCompany, countJournaledMigrationEntities } from "./company-migration-provenance.js";
import type { StorageService } from "../storage/types.js";
import { companySkillService } from "./company-skills.js";
import { matchesJournaledMigrationFile, migrationManagedFileWriter, removeJournaledMigrationFile } from "./company-migration-files.js";
import type { companyPortabilityService } from "./company-portability.js";
import { MIGRATION_SAFE_PLAN_ERRORS, validateMigrationManifest } from "./company-migration-validation.js";
import { appendMigrationEvent, companyTransferRunService, migrationCompanyFingerprint, migrationRowFingerprint, parseMigrationResource, readMigrationHistory } from "./company-transfer-runs.js";
import { migrationRunKey } from "./company-migration-key.js";
import { grantsForHumanRole } from "./company-member-roles.js";
import { projectService } from "./projects.js";
import { agentService } from "./agents.js";
import { accessService } from "./access.js";
import { secretService } from "./secrets.js";
import { documentService } from "./documents.js";
import { issueService } from "./issues.js";
import { workProductService } from "./work-products.js";
import { routineService } from "./routines.js";
import type { ImportIssueAttachmentRow, ImportIssueCommentRow, ImportIssueDocumentRow, ImportIssueRow, ImportIssueWorkProductRow } from "./import-write-types.js";

type Portability = ReturnType<typeof companyPortabilityService>;

function applyingDestination(runId: string, companyId: string) {
  return and(
    eq(companyTransferRuns.id, runId),
    eq(companyTransferRuns.companyId, companyId),
    eq(companyTransferRuns.direction, "import"),
    eq(companyTransferRuns.status, "applying"),
    sql`${companyTransferRuns.containerRef}->>'kind' = 'company_migration'`,
    sql`${companyTransferRuns.containerRef}->>'destinationClaimed' = 'true'`,
    sql`${companyTransferRuns.containerRef}->>'destinationCompanyId' = ${companyId}`,
    sql`nullif(${companyTransferRuns.containerRef}->>'sourceCompanyId', '') <> ${companyId}`,
    sql`${companyTransferRuns.actorKey} = 'company_migration:' || (${companyTransferRuns.containerRef}->>'sourceCompanyId')`,
  );
}

export async function provisionMigrationOwner(db: Db, runId: string, companyId: string, actorUserId: string | null | undefined, options?: { verifyCheckpoint: boolean }) {
  await db.transaction(async (tx) => {
    const ownedRun = applyingDestination(runId, companyId);
    const [claim] = await tx.select({
      provenance: companyTransferRuns.containerRef,
      ownerRecorded: sql<boolean>`${companyTransferRuns.containerRef} ? 'ownerProvenance'`,
    })
      .from(companyTransferRuns).where(ownedRun).for("update");
    if (!claim) throw new Error("Migration owner provisioning rejected");
    if (options?.verifyCheckpoint && !await matchesJournaledMigrationRows(tx, companyId, claim.provenance)) {
      throw new Error("Migration destination changed before owner provisioning");
    }

    const principalId = actorUserId ?? "board";
    if (claim.ownerRecorded) {
      if (!options?.verifyCheckpoint) throw new Error("Migration owner was already provisioned");
      const [owner] = await tx.select({ id: companyMemberships.id }).from(companyMemberships).where(and(
        eq(companyMemberships.companyId, companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, principalId),
        eq(companyMemberships.membershipRole, "owner"),
        eq(companyMemberships.status, "active"),
      ));
      if (!owner) throw new Error("Migration retry must preserve the provisioned owner");
      return;
    }
    const [membership] = await tx.insert(companyMemberships).values({
      companyId, principalType: "user", principalId, membershipRole: "owner", status: "active",
    }).returning({ id: companyMemberships.id, fingerprint: migrationRowFingerprint("company_memberships") });
    if (!membership) throw new Error("Migration owner membership was not created");

    const defaults = grantsForHumanRole("owner");
    const grants = defaults.length === 0 ? [] : await tx.insert(principalPermissionGrants).values(
      defaults.map(({ permissionKey, scope }) => ({
        companyId, principalType: "user", principalId, permissionKey, scope: scope ?? null,
        grantedByUserId: actorUserId ?? null,
      })),
    ).returning({ id: principalPermissionGrants.id, fingerprint: migrationRowFingerprint("principal_permission_grants") });
    if (grants.length !== defaults.length) throw new Error("Migration owner grants were not created");

    const [saved] = await tx.update(companyTransferRuns).set({
      containerRef: appendMigrationEvent("owner:committed", sql`${companyTransferRuns.containerRef} || jsonb_build_object('ownerProvenance', ${JSON.stringify({ membership, grants })}::jsonb)`),
      updatedAt: new Date(),
    }).where(ownedRun).returning({ id: companyTransferRuns.id });
    if (!saved) throw new Error("Migration owner provenance was not recorded");
  });
}

export async function recordMigrationAsset(
  db: Db,
  runId: string,
  companyId: string,
  data: Omit<typeof assets.$inferInsert, "companyId">,
  placement: boolean | { issueId: string; issueCommentId: string | null } | { sourceAssetId: string },
) {
  const attachment = typeof placement === "object" && "issueId" in placement ? placement : null;
  const sourceAssetId = typeof placement === "object" && "sourceAssetId" in placement ? placement.sourceAssetId : undefined;
  const logo = placement === true;
  const namespace = attachment ? `issues/${attachment.issueId}` : `assets/${logo ? "companies" : "general"}`;
  const resource = parseMigrationResource(companyId, data.objectKey);
  if (resource?.kind !== "object" || !data.objectKey.startsWith(`${companyId}/${namespace}/`)) {
    throw new Error("Invalid migration asset reservation");
  }
  return db.transaction(async (tx) => {
    const ownedRun = and(
      applyingDestination(runId, companyId),
      sql`${companyTransferRuns.completedParts} @> ${JSON.stringify([data.objectKey])}::jsonb`,
      sql`${companyTransferRuns.containerRef}->'storageDigests'->>${data.objectKey} = ${data.sha256}`,
      sql`not (coalesce(${companyTransferRuns.containerRef}->'assetProvenance', '{}'::jsonb) ? ${data.objectKey})`,
    );
    const [claim] = await tx.select({ id: companyTransferRuns.id })
      .from(companyTransferRuns).where(ownedRun).for("update");
    if (!claim) throw new Error("Migration asset recording rejected");

    if (attachment) {
      const [issue] = await tx.select({ id: issues.id }).from(issues)
        .where(and(eq(issues.id, attachment.issueId), eq(issues.companyId, companyId))).for("share");
      if (!issue) throw new Error("Migration attachment issue does not belong to the destination");
      if (attachment.issueCommentId !== null) {
        const [comment] = await tx.select({ id: issueComments.id }).from(issueComments)
          .where(and(eq(issueComments.id, attachment.issueCommentId), eq(issueComments.issueId, issue.id), eq(issueComments.companyId, companyId))).for("share");
        if (!comment) throw new Error("Migration attachment comment does not belong to the issue");
      }
    }

    const [created] = await tx.insert(assets).values({ ...data, companyId }).returning({
      ...getTableColumns(assets), fingerprint: migrationRowFingerprint("assets"),
    });
    if (!created) throw new Error("Migration asset was not created");
    const { fingerprint, ...asset } = created;
    const logoRows = logo ? await tx.insert(companyLogos).values({ companyId, assetId: asset.id }).returning({
      id: companyLogos.id, fingerprint: migrationRowFingerprint("company_logos"),
    }) : [];
    if (logo && logoRows.length !== 1) throw new Error("Migration logo was not created");

    const attachmentRows = attachment ? await tx.insert(issueAttachments).values({
      companyId, assetId: asset.id, issueId: attachment.issueId, issueCommentId: attachment.issueCommentId,
    }).returning({ id: issueAttachments.id, fingerprint: migrationRowFingerprint("issue_attachments") }) : [];
    if (attachment && attachmentRows.length !== 1) throw new Error("Migration attachment was not created");

    const provenance = { [data.objectKey]: {
      id: asset.id, fingerprint, logo: logoRows[0] ?? null,
      ...(attachment ? { attachment: attachmentRows[0] } : {}),
      ...(sourceAssetId ? { sourceAssetId } : {}),
    } };
    const [saved] = await tx.update(companyTransferRuns).set({
      containerRef: appendMigrationEvent("asset:committed", sql`${companyTransferRuns.containerRef} || jsonb_build_object('assetProvenance', coalesce(${companyTransferRuns.containerRef}->'assetProvenance', '{}'::jsonb) || ${JSON.stringify(provenance)}::jsonb)`),
      updatedAt: new Date(),
    }).where(ownedRun).returning({ id: companyTransferRuns.id });
    if (!saved) throw new Error("Migration asset provenance was not recorded");
    return asset;
  });
}

export async function createMigrationAgent(
  db: Db,
  runId: string,
  companyId: string,
  data: Omit<typeof agents.$inferInsert, "companyId" | "id"> & { id: string },
  populate: (
    agent: Awaited<ReturnType<ReturnType<typeof agentService>["create"]>>,
    service: Pick<ReturnType<typeof agentService>, "update">,
    access: Pick<ReturnType<typeof accessService>, "ensureMembership" | "setPrincipalPermission">,
  ) => Promise<Awaited<ReturnType<ReturnType<typeof agentService>["create"]>>>,
  sourceSlug?: string,
) {
  const reservation = `${companyId}/managed/instructions/${data.id}`;
  return db.transaction(async (tx) => {
    const ownedRun = and(
      applyingDestination(runId, companyId),
      sql`${companyTransferRuns.completedParts} @> ${JSON.stringify([reservation])}::jsonb`,
      sql`not (coalesce(${companyTransferRuns.containerRef}->'agentProvenance', '{}'::jsonb) ? ${data.id})`,
    );
    const [claim] = await tx.select({ id: companyTransferRuns.id }).from(companyTransferRuns).where(ownedRun).for("update");
    if (!claim) throw new Error("Migration agent recording rejected");

    const txDb = tx as unknown as Db;
    const service = agentService(txDb);
    const created = await service.create(companyId, data);
    const agent = await populate(created, service, accessService(txDb));
    if (agent.id !== created.id || agent.companyId !== companyId) throw new Error("Migration agent identity changed");
    const [row] = await tx.select({ fingerprint: migrationRowFingerprint(getTableName(agents)) })
      .from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, agent.id)));
    if (!row) throw new Error("Migration agent was not created");
    const memberships = await tx.select({ id: companyMemberships.id, fingerprint: migrationRowFingerprint(getTableName(companyMemberships)) })
      .from(companyMemberships).where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalType, "agent"), eq(companyMemberships.principalId, agent.id)));
    const grants = await tx.select({ id: principalPermissionGrants.id, fingerprint: migrationRowFingerprint(getTableName(principalPermissionGrants)) })
      .from(principalPermissionGrants).where(and(eq(principalPermissionGrants.companyId, companyId), eq(principalPermissionGrants.principalType, "agent"), eq(principalPermissionGrants.principalId, agent.id)));
    const secretBindings = await tx.select({ id: companySecretBindings.id, fingerprint: migrationRowFingerprint(getTableName(companySecretBindings)) })
      .from(companySecretBindings).where(and(eq(companySecretBindings.companyId, companyId), eq(companySecretBindings.targetType, "agent"), eq(companySecretBindings.targetId, agent.id)));
    const declarations = await tx.select({ id: userSecretDeclarations.id, fingerprint: migrationRowFingerprint(getTableName(userSecretDeclarations)) })
      .from(userSecretDeclarations).where(and(eq(userSecretDeclarations.companyId, companyId), eq(userSecretDeclarations.targetType, "agent"), eq(userSecretDeclarations.targetId, agent.id)));
    const audit = await tx.select({ id: activityLog.id, fingerprint: migrationRowFingerprint(getTableName(activityLog)) })
      .from(activityLog).where(and(eq(activityLog.companyId, companyId), eq(activityLog.entityType, "agent"), eq(activityLog.entityId, agent.id)));
    const provenance = { [agent.id]: { ...row, sourceSlug, memberships, grants, secretBindings, userSecretDeclarations: declarations, audit } };
    const [saved] = await tx.update(companyTransferRuns).set({
      containerRef: appendMigrationEvent("agent:committed", sql`${companyTransferRuns.containerRef} || jsonb_build_object('agentProvenance', coalesce(${companyTransferRuns.containerRef}->'agentProvenance', '{}'::jsonb) || ${JSON.stringify(provenance)}::jsonb)`),
      updatedAt: new Date(),
    }).where(ownedRun).returning({ id: companyTransferRuns.id });
    if (!saved) throw new Error("Migration agent provenance was not recorded");
    return agent;
  });
}

export async function linkMigrationAgent(db: Db, runId: string, companyId: string, agentId: string, managerId: string) {
  await db.transaction(async (tx) => {
    const ownedRun = and(
      applyingDestination(runId, companyId),
      sql`(${companyTransferRuns.containerRef}->'agentProvenance') ? ${managerId}`,
    );
    const [claim] = await tx.select({ fingerprint: sql<string | null>`${companyTransferRuns.containerRef}->'agentProvenance'->${agentId}::text->>'fingerprint'` })
      .from(companyTransferRuns).where(ownedRun).for("update");
    const [row] = await tx.select({ fingerprint: migrationRowFingerprint(getTableName(agents)), reportsTo: agents.reportsTo })
      .from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId))).for("update");
    if (!claim?.fingerprint || row?.fingerprint !== claim.fingerprint) {
      throw new Error("Migration reporting link rejected for an unowned or modified agent");
    }
    if (row.reportsTo === managerId) return;
    const updated = await agentService(tx as unknown as Db).update(agentId, { reportsTo: managerId });
    if (!updated) throw new Error("Migration reporting link was not recorded");
    const [linked] = await tx.select({ fingerprint: migrationRowFingerprint(getTableName(agents)) })
      .from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
    if (!linked) throw new Error("Migration agent was not found after reporting update");
    const [saved] = await tx.update(companyTransferRuns).set({
      containerRef: appendMigrationEvent("reporting_link:committed", sql`jsonb_set(${companyTransferRuns.containerRef}, array['agentProvenance', ${agentId}::text, 'fingerprint'], to_jsonb(${linked.fingerprint}::text))`),
      updatedAt: new Date(),
    }).where(ownedRun).returning({ id: companyTransferRuns.id });
    if (!saved) throw new Error("Migration agent provenance was not updated");
  });
}

export async function createMigrationProject(
  db: Db,
  runId: string,
  companyId: string,
  data: Pick<typeof projects.$inferInsert, "name" | "description" | "leadAgentId" | "targetDate" | "color" | "icon" | "status" | "env" | "executionWorkspacePolicy">,
  populate: (
    project: Awaited<ReturnType<ReturnType<typeof projectService>["create"]>>,
    service: Pick<ReturnType<typeof projectService>, "createWorkspace" | "update">,
  ) => Promise<void>,
  checkpoint?: { sourceSlug: string; workspaceIds: ReadonlyMap<string, string> },
): Promise<Awaited<ReturnType<ReturnType<typeof projectService>["create"]>>> {
  return db.transaction(async (tx) => {
    const ownedRun = applyingDestination(runId, companyId);
    const [claim] = await tx.select({ id: companyTransferRuns.id })
      .from(companyTransferRuns).where(ownedRun).for("update");
    if (!claim) throw new Error("Migration project recording rejected");

    // Reuse project naming and primary-workspace rules on the same connection.
    const service = projectService(tx as unknown as Db);
    const project = await service.create(companyId, data);
    await secretService(tx).syncEnvBindingsForTarget(companyId,
      { targetType: "project", targetId: project.id }, data.env ?? {}, { db: tx });
    await populate(project, service);

    const [row] = await tx.select({ fingerprint: migrationRowFingerprint(getTableName(projects)) })
      .from(projects).where(and(eq(projects.companyId, companyId), eq(projects.id, project.id)));
    if (!row) throw new Error("Migration project was not created");
    const workspaces = await tx.select({ id: projectWorkspaces.id, fingerprint: migrationRowFingerprint(getTableName(projectWorkspaces)) })
      .from(projectWorkspaces).where(and(eq(projectWorkspaces.companyId, companyId), eq(projectWorkspaces.projectId, project.id)));
    const secretBindings = await tx.select({ id: companySecretBindings.id, fingerprint: migrationRowFingerprint(getTableName(companySecretBindings)) })
      .from(companySecretBindings).where(and(eq(companySecretBindings.companyId, companyId), eq(companySecretBindings.targetType, "project"), eq(companySecretBindings.targetId, project.id)));
    const declarations = await tx.select({ id: userSecretDeclarations.id, fingerprint: migrationRowFingerprint(getTableName(userSecretDeclarations)) })
      .from(userSecretDeclarations).where(and(eq(userSecretDeclarations.companyId, companyId), eq(userSecretDeclarations.targetType, "project"), eq(userSecretDeclarations.targetId, project.id)));

    const workspaceRefs = checkpoint ? [...checkpoint.workspaceIds] : undefined;
    if (workspaceRefs && (workspaceRefs.length !== workspaces.length
      || new Set(workspaceRefs.map(([, id]) => id)).size !== workspaces.length
      || workspaceRefs.some(([, id]) => !workspaces.some((workspace) => workspace.id === id)))) {
      throw new Error("Migration workspace references do not match the created project");
    }
    const provenance = { [project.id]: {
      ...row, workspaces, secretBindings, userSecretDeclarations: declarations,
      ...(checkpoint ? { sourceSlug: checkpoint.sourceSlug, workspaceRefs } : {}),
    } };
    const [saved] = await tx.update(companyTransferRuns).set({
      containerRef: appendMigrationEvent("project:committed", sql`${companyTransferRuns.containerRef} || jsonb_build_object('projectProvenance', coalesce(${companyTransferRuns.containerRef}->'projectProvenance', '{}'::jsonb) || ${JSON.stringify(provenance)}::jsonb)`),
      updatedAt: new Date(),
    }).where(ownedRun).returning({ id: companyTransferRuns.id });
    if (!saved) throw new Error("Migration project provenance was not recorded");
    return project;
  });
}

export async function createMigrationLabel(
  db: Db, runId: string, companyId: string, input: Pick<typeof labels.$inferInsert, "name" | "color">,
) {
  return db.transaction(async (tx) => {
    const ownedRun = applyingDestination(runId, companyId);
    const [claim] = await tx.select({ id: companyTransferRuns.id }).from(companyTransferRuns).where(ownedRun).for("update");
    if (!claim) throw new Error("Migration label recording rejected");
    const [label] = await tx.insert(labels).values({ companyId, name: input.name.trim(), color: input.color })
      .returning({ ...getTableColumns(labels), fingerprint: migrationRowFingerprint(getTableName(labels)) });
    if (!label) throw new Error("Migration label was not created");
    const { fingerprint, ...row } = label;
    const [saved] = await tx.update(companyTransferRuns).set({
      containerRef: appendMigrationEvent("label:committed", sql`${companyTransferRuns.containerRef} || jsonb_build_object('labelProvenance', coalesce(${companyTransferRuns.containerRef}->'labelProvenance', '{}'::jsonb) || jsonb_build_object(${row.id}::text, ${fingerprint}::text))`),
      updatedAt: new Date(),
    }).where(ownedRun).returning({ id: companyTransferRuns.id });
    if (!saved) throw new Error("Migration label provenance was not recorded");
    return row;
  });
}

export async function createMigrationIssues(db: Db, runId: string, companyId: string, batch: {
  issues: ImportIssueRow[];
  comments: ImportIssueCommentRow[];
  documents: ImportIssueDocumentRow[];
  workProducts: ImportIssueWorkProductRow[];
  attachments?: ImportIssueAttachmentRow[];
  relations: Array<{ issueId: string; relatedIssueId: string }>;
  actorUserId?: string | null;
}) {
  const ids = new Set(batch.issues.map(({ id }) => id));
  if ([...batch.comments, ...batch.documents, ...batch.workProducts, ...(batch.attachments ?? [])].some((row) => row.companyId !== companyId || !ids.has(row.issueId)) ||
      batch.relations.some((row) => !ids.has(row.issueId) || !ids.has(row.relatedIssueId))) {
    throw new Error("Migration issue batch refers to an issue outside the batch");
  }
  if (ids.size === 0) return;
  return db.transaction(async (tx) => {
    const ownedRun = and(applyingDestination(runId, companyId), sql`not (${companyTransferRuns.containerRef} ? 'issueProvenance')`);
    const [claim] = await tx.select({ initialFingerprint: sql<string | null>`${companyTransferRuns.containerRef}->>'initialCompanyFingerprint'` })
      .from(companyTransferRuns).where(ownedRun).for("update");
    if (!claim) throw new Error("Migration issue recording rejected");
    const [initialCompany] = await tx.select({ fingerprint: migrationCompanyFingerprint })
      .from(companies).where(eq(companies.id, companyId)).for("update");
    if (!initialCompany || initialCompany.fingerprint !== claim.initialFingerprint) {
      throw new Error("Migration issue destination changed before the batch");
    }
    const txDb = tx as unknown as Db;
    const service = issueService(txDb);
    const issueIds = [...ids];
    await service.importIssues(companyId, batch.issues);
    if (batch.actorUserId) await service.archiveImportedInbox(companyId, issueIds, batch.actorUserId);
    await service.addImportedComments(batch.comments);
    // Savepoints keep asset rows and their journal inside the issue transaction.
    for (const { issueId, issueCommentId, companyId: _, ...assetData } of batch.attachments ?? []) {
      await recordMigrationAsset(txDb, runId, companyId, assetData, { issueId, issueCommentId });
    }
    await documentService(txDb).createIssueDocumentsForImport(batch.documents);
    await workProductService(txDb).createManyForImport(batch.workProducts);
    if (batch.relations.length > 0) {
      await tx.insert(issueRelations).values(batch.relations.map((row) => ({
        ...row, companyId, type: "blocks" as const, createdByUserId: batch.actorUserId ?? null,
      }))).onConflictDoNothing();
    }

    // New issue ids are not visible to other transactions before commit. Scope
    // each lookup to those ids, rather than adopting unrelated destination data.
    const [company] = await tx.select({ issueCounter: companies.issueCounter, fingerprint: migrationCompanyFingerprint })
      .from(companies).where(eq(companies.id, companyId));
    if (!company) throw new Error("Migration issue destination missing");
    const documentIds = tx.select({ id: issueDocuments.documentId }).from(issueDocuments)
      .where(and(eq(issueDocuments.companyId, companyId), inArray(issueDocuments.issueId, issueIds)));
    const provenance = {
      attachmentsCommitted: true,
      issueCounter: company.issueCounter,
      companyFingerprint: company.fingerprint,
      issues: await tx.select({ id: issues.id, fingerprint: migrationRowFingerprint(getTableName(issues)) })
        .from(issues).where(and(eq(issues.companyId, companyId), inArray(issues.id, issueIds))),
      labels: await tx.select({ issueId: issueLabels.issueId, labelId: issueLabels.labelId, fingerprint: migrationRowFingerprint(getTableName(issueLabels)) })
        .from(issueLabels).where(and(eq(issueLabels.companyId, companyId), inArray(issueLabels.issueId, issueIds))),
      inboxArchives: await tx.select({ issueId: issueInboxArchives.issueId, userId: issueInboxArchives.userId, fingerprint: migrationRowFingerprint(getTableName(issueInboxArchives)) })
        .from(issueInboxArchives).where(and(eq(issueInboxArchives.companyId, companyId), inArray(issueInboxArchives.issueId, issueIds))),
      comments: await tx.select({ id: issueComments.id, fingerprint: migrationRowFingerprint(getTableName(issueComments)) })
        .from(issueComments).where(and(eq(issueComments.companyId, companyId), inArray(issueComments.issueId, issueIds))),
      documents: await tx.select({ id: documents.id, fingerprint: migrationRowFingerprint(getTableName(documents)) })
        .from(documents).where(and(eq(documents.companyId, companyId), inArray(documents.id, documentIds))),
      revisions: await tx.select({ id: documentRevisions.id, fingerprint: migrationRowFingerprint(getTableName(documentRevisions)) })
        .from(documentRevisions).where(and(eq(documentRevisions.companyId, companyId), inArray(documentRevisions.documentId, documentIds))),
      documentLinks: await tx.select({ issueId: issueDocuments.issueId, documentId: issueDocuments.documentId, key: issueDocuments.key, fingerprint: migrationRowFingerprint(getTableName(issueDocuments)) })
        .from(issueDocuments).where(and(eq(issueDocuments.companyId, companyId), inArray(issueDocuments.issueId, issueIds))),
      workProducts: await tx.select({ id: issueWorkProducts.id, fingerprint: migrationRowFingerprint(getTableName(issueWorkProducts)) })
        .from(issueWorkProducts).where(and(eq(issueWorkProducts.companyId, companyId), inArray(issueWorkProducts.issueId, issueIds))),
      relations: await tx.select({ id: issueRelations.id, fingerprint: migrationRowFingerprint(getTableName(issueRelations)) })
        .from(issueRelations).where(and(eq(issueRelations.companyId, companyId), inArray(issueRelations.issueId, issueIds))),
    };
    const [saved] = await tx.update(companyTransferRuns).set({
      containerRef: appendMigrationEvent("issues:committed", sql`${companyTransferRuns.containerRef} || jsonb_build_object('issueProvenance', ${JSON.stringify(provenance)}::jsonb)`),
      updatedAt: new Date(),
    }).where(ownedRun).returning({ id: companyTransferRuns.id });
    if (!saved) throw new Error("Migration issue provenance was not recorded");
  });
}

export async function getMigrationStatus(db: Db, sourceCompanyId: string, runId: string) {
  const run = await companyTransferRunService.getRun(db, runId);
  const ref = run?.containerRef;
  if (!run || run.direction !== "import" || typeof ref !== "object" || ref === null || Array.isArray(ref)) return null;
  if (!("kind" in ref) || ref.kind !== "company_migration" || !("sourceCompanyId" in ref) || ref.sourceCompanyId !== sourceCompanyId) return null;
  const destinationClaimed = "destinationClaimed" in ref && ref.destinationClaimed === true;
  const archived = "destinationArchived" in ref && ref.destinationArchived === true;
  const rollbackComplete = run.status === "rolled_back";
  return {
    runId: run.id,
    status: run.status,
    history: readMigrationHistory(ref),
    steps: {
      destinationClaimed,
      createdCounts: countJournaledMigrationEntities(ref),
      databaseRollback: archived || rollbackComplete ? "completed" : "not_completed",
      storageRollback: rollbackComplete ? "completed" : archived ? "pending" : "not_started",
    },
  };
}

async function assertEmptyMigrationSkillLibrary(db: Pick<Db, "select">, companyId: string) {
  const existingSkills = await db.select({ id: companySkills.id }).from(companySkills).where(eq(companySkills.companyId, companyId)).limit(1);
  const existingFolders = await db.select({ id: folders.id }).from(folders).where(eq(folders.companyId, companyId)).limit(1);
  if (existingSkills.length || existingFolders.length) throw conflict("Migration requires an empty skill library and folder tree.");
}

export async function importMigrationSkills(db: Db, runId: string, companyId: string, files: Record<string, string>) {
  // Reject an existing library before reserving or publishing files. Recheck
  // under lock before importing rows: the file journal must commit separately.
  await assertEmptyMigrationSkillLibrary(db, companyId);
  await companyTransferRunService.reserveMigrationManagedDirectory(db, runId, companyId, { kind: "company_skills" });
  const migrationSkillLocations = await companySkillService(db).prepareMigrationSkillFiles(
    companyId, files, migrationManagedFileWriter(db, runId, companyId, { kind: "company_skills" }),
  );
  return db.transaction(async (tx) => {
    const ownedRun = applyingDestination(runId, companyId);
    const [claim] = await tx.select({ id: companyTransferRuns.id }).from(companyTransferRuns).where(ownedRun).for("update");
    if (!claim) throw new Error("Migration skill recording rejected");
    await tx.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId)).for("update");
    await assertEmptyMigrationSkillLibrary(tx, companyId);
    const folderScope = eq(folders.companyId, companyId);

    const imported = await companySkillService(tx as unknown as Db).importPackageFiles(companyId, files, { skipInventoryRefresh: true, migrationSkillLocations });
    const skills = await tx.select({ id: companySkills.id, fingerprint: migrationRowFingerprint(getTableName(companySkills)) })
      .from(companySkills).where(eq(companySkills.companyId, companyId));
    const skillFolders = await tx.select({ id: folders.id, fingerprint: migrationRowFingerprint(getTableName(folders)) })
      .from(folders).where(folderScope);
    const refs = new Map<string, string>();
    for (const entry of imported) {
      refs.set(entry.originalKey, entry.skill.key);
      refs.set(entry.originalSlug, entry.skill.key);
    }
    const provenance = { skills, folders: skillFolders, refs: [...refs] };
    const [saved] = await tx.update(companyTransferRuns).set({
      containerRef: appendMigrationEvent("skills:committed", sql`${companyTransferRuns.containerRef} || jsonb_build_object('skillProvenance', ${JSON.stringify(provenance)}::jsonb)`),
      updatedAt: new Date(),
    }).where(ownedRun).returning({ id: companyTransferRuns.id });
    if (!saved) throw new Error("Migration skill provenance was not recorded");
    return imported;
  });
}

export async function createMigrationRoutine(
  db: Db,
  runId: string,
  companyId: string,
  populate: (service: Pick<ReturnType<typeof routineService>, "create" | "createTrigger">) =>
    ReturnType<ReturnType<typeof routineService>["create"]>,
  sourceSlug?: string,
) {
  return db.transaction(async (tx) => {
    const ownedRun = applyingDestination(runId, companyId);
    const [claim] = await tx.select({ id: companyTransferRuns.id }).from(companyTransferRuns).where(ownedRun).for("update");
    if (!claim) throw new Error("Migration routine recording rejected");

    const service = routineService(tx as unknown as Db);
    let createdId: string | undefined;
    const created = await populate({
      create: async (targetId, input, actor) => {
        if (createdId || targetId !== companyId || input.env != null) throw new Error("Invalid migration routine creation");
        const routine = await service.create(targetId, { ...input, status: "paused" }, actor);
        createdId = routine.id;
        return routine;
      },
      createTrigger: (routineId, input, actor) => {
        if (routineId !== createdId) throw new Error("Migration trigger must belong to the imported routine");
        // Webhook creation provisions a credential through a provider outside
        // this transaction. Do not import external integrations via migration.
        if (input.kind === "webhook") throw new Error("Webhook triggers are not supported by migration");
        return service.createTrigger(routineId, { ...input, enabled: false }, actor);
      },
    });
    if (created.id !== createdId) throw new Error("Migration routine identity changed");
    const scope = and(eq(routines.companyId, companyId), eq(routines.id, created.id));
    const [row] = await tx.select({ fingerprint: migrationRowFingerprint(getTableName(routines)) }).from(routines).where(scope);
    if (!row) throw new Error("Migration routine was not created");
    const triggers = await tx.select({ id: routineTriggers.id, fingerprint: migrationRowFingerprint(getTableName(routineTriggers)) })
      .from(routineTriggers).where(and(eq(routineTriggers.companyId, companyId), eq(routineTriggers.routineId, created.id)));
    const revisions = await tx.select({ id: routineRevisions.id, fingerprint: migrationRowFingerprint(getTableName(routineRevisions)) })
      .from(routineRevisions).where(and(eq(routineRevisions.companyId, companyId), eq(routineRevisions.routineId, created.id)));
    // Routine revisions also own a description document and its history.
    const linkScope = and(eq(routineDocuments.companyId, companyId), eq(routineDocuments.routineId, created.id));
    const documentIds = tx.select({ id: routineDocuments.documentId }).from(routineDocuments).where(linkScope);
    const documentLinks = await tx.select({ id: routineDocuments.id, fingerprint: migrationRowFingerprint(getTableName(routineDocuments)) })
      .from(routineDocuments).where(linkScope);
    const descriptionDocuments = await tx.select({ id: documents.id, fingerprint: migrationRowFingerprint(getTableName(documents)) })
      .from(documents).where(and(eq(documents.companyId, companyId), inArray(documents.id, documentIds)));
    const descriptionRevisions = await tx.select({ id: documentRevisions.id, fingerprint: migrationRowFingerprint(getTableName(documentRevisions)) })
      .from(documentRevisions).where(and(eq(documentRevisions.companyId, companyId), inArray(documentRevisions.documentId, documentIds)));
    const provenance = { [created.id]: { ...row, triggers, revisions, sourceSlug, documentLinks, descriptionDocuments, descriptionRevisions } };
    const [saved] = await tx.update(companyTransferRuns).set({
      containerRef: appendMigrationEvent("routine:committed", sql`${companyTransferRuns.containerRef} || jsonb_build_object('routineProvenance', coalesce(${companyTransferRuns.containerRef}->'routineProvenance', '{}'::jsonb) || ${JSON.stringify(provenance)}::jsonb)`),
      updatedAt: new Date(),
    }).where(ownedRun).returning({ id: companyTransferRuns.id });
    if (!saved) throw new Error("Migration routine provenance was not recorded");
    return created;
  });
}

async function verifyMigrationObject(storage: StorageService | undefined, companyId: string, objectKey: string, ref: unknown) {
  if (!storage) throw new Error("Migration storage unavailable");
  const expected = (ref as { storageDigests?: Record<string, unknown> } | null)?.storageDigests?.[objectKey];
  if (storage.verifyMigrationObject && typeof expected === "string") {
    // A missing published file may still have an incomplete staged upload.
    return await storage.verifyMigrationObject(companyId, objectKey, expected) ? { storage, ifMatch: expected } : null;
  }
  let object;
  try {
    object = await storage.getObject(companyId, objectKey);
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return null;
    throw error;
  }
  const hash = createHash("sha256");
  for await (const chunk of object.stream) hash.update(chunk);
  if (hash.digest("hex") !== expected) throw new Error("Destination storage differs from the migration journal");
  const ifMatch = storage.provider === "local_disk" ? expected as string : object.etag;
  if (!ifMatch) throw new Error("Migration object identity unavailable");
  return { storage, ifMatch };
}

// Storage recovery is retryable after transactional database cleanup.
export async function recoverMigrationStorage(db: Db, storage: StorageService | undefined, sourceCompanyId: string, runId: string, alreadyClaimed = false) {
  const ledger = companyTransferRunService;
  const run = await ledger.getRun(db, runId);
  const ref = run?.containerRef as { destinationClaimed?: unknown; destinationCompanyId?: unknown; destinationArchived?: unknown; sourceCompanyId?: unknown } | null;
  if (!run || ref?.sourceCompanyId !== sourceCompanyId || ref.destinationClaimed !== true || typeof ref.destinationCompanyId !== "string"
    || (run.companyId !== null && (ref.destinationArchived !== true || run.companyId !== ref.destinationCompanyId))) {
    throw notFound("Migration rollback is not available.");
  }
  const destinationId = ref.destinationCompanyId;
  if (alreadyClaimed ? run.status !== "rolling_back" : !await ledger.claimMigrationRollback(db, runId, sourceCompanyId, { cleanedDestinationId: destinationId })) {
    throw conflict("Migration is not available for recovery.");
  }
  try {
    const claimed = await ledger.getRun(db, runId);
    if (!claimed) throw new Error("Migration claim missing");
    const resources = claimed.completedParts.map((part) => {
      const resource = parseMigrationResource(destinationId, part);
      if (!resource) throw new Error("Unsupported migration resource");
      return { part, resource };
    });
    for (const { part, resource } of resources) {
      await db.transaction(async (tx) => {
        // Validate and tentatively acknowledge the reservation before touching
        // storage. The UPDATE holds the run lock and rolls back if deletion
        // throws or the process dies before commit. Deleting twice is safe.
        if (!await ledger.acknowledgeMigrationObjectDeletion(tx, runId, destinationId, part)) {
          throw new Error("Migration storage acknowledgement rejected");
        }
        if (resource.kind === "object") {
          const verified = await verifyMigrationObject(storage, destinationId, resource.objectKey, claimed.containerRef);
          if (verified) await verified.storage.deleteObject(destinationId, resource.objectKey, verified.ifMatch);
        } else if (resource.kind === "managed_file") {
          await removeJournaledMigrationFile(destinationId, resource.directory, resource.relativePath, resource.sha256, resource.identity, resource.stagingId);
        }
        // Directory reservations alone do not authorize deleting any files.
      });
    }
    if (!await ledger.finishMigrationRollback(db, runId)) throw new Error("Migration settlement rejected");
    return { runId, status: "rolled_back" as const };
  } catch {
    await ledger.releaseMigrationRollbackClaim(db, runId, "storage recovery failed");
    throw conflict("Migration storage recovery failed; inspect the run before retrying.");
  }
}

export async function rollbackCompanyMigration(db: Db, storage: StorageService | undefined, sourceCompanyId: string, runId: string) {
  const ledger = companyTransferRunService;
  const run = await ledger.getRun(db, runId);
  const companyId = run?.companyId;
  const ref = run?.containerRef as { destinationArchived?: unknown } | null;
  if (!companyId || ref?.destinationArchived === true) return recoverMigrationStorage(db, storage, sourceCompanyId, runId);
  try {
    await db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      if (!await ledger.claimMigrationRollback(tx, runId, sourceCompanyId)) throw new Error("Migration claim rejected");
      const claimed = await ledger.getRun(txDb, runId);
      if (!claimed || claimed.companyId !== companyId || !await matchesJournaledMigrationRows(tx, companyId, claimed.containerRef)) {
        throw new Error("Destination differs from the migration journal");
      }
      // Missing resources may never have been published. Changed resources
      // must not lose their owning database rows when we archive the destination.
      for (const part of claimed.completedParts) {
        const resource = parseMigrationResource(companyId, part);
        if (!resource || (resource.kind === "managed_file" && !await matchesJournaledMigrationFile(
          companyId, resource.directory, resource.relativePath, resource.sha256, resource.identity, { allowMissing: true },
        ))) {
          throw new Error("Destination storage differs from the migration journal");
        }
        if (resource.kind === "object") await verifyMigrationObject(storage, companyId, resource.objectKey, claimed.containerRef);
      }
      await archiveJournaledMigrationCompany(tx, companyId);
      if (!await ledger.markMigrationDatabaseCleanupComplete(tx, runId, companyId)) throw new Error("Migration archival was not journaled");
    });
  } catch {
    throw conflict("Migration rollback refused; the destination was not archived.");
  }
  return recoverMigrationStorage(db, storage, sourceCompanyId, runId, true);
}

async function claimMigrationAtDestinationCheckpoint(
  db: Db, runId: string, sourceCompanyId: string, companyId: string,
  actorUserId: string | null, storage: StorageService | undefined,
) {
  return db.transaction(async (tx) => {
    // Win the same ledger lock as rollback before checking the live destination.
    const [claim] = await tx.update(companyTransferRuns).set({ containerRef: appendMigrationEvent("apply:resumed"), status: "applying", error: null, finishedAt: null, updatedAt: new Date() })
      .where(and(
        eq(companyTransferRuns.id, runId), eq(companyTransferRuns.companyId, companyId),
        eq(companyTransferRuns.direction, "import"), eq(companyTransferRuns.status, "failed"),
        eq(companyTransferRuns.actorKey, `company_migration:${sourceCompanyId}`),
        sql`${companyTransferRuns.containerRef}->>'sourceCompanyId' = ${sourceCompanyId}`,
        // Storage digests are part of the checkpoint; orphan cleanup verifies them before deletion.
        sql`${companyTransferRuns.containerRef} - array['kind', 'history', 'sourceCompanyId', 'destinationClaimed', 'destinationCompanyId', 'initialCompanyFingerprint', 'ownerProvenance', 'skillProvenance', 'agentProvenance', 'projectProvenance', 'labelProvenance', 'assetProvenance', 'routineProvenance', 'issueProvenance', 'storageDigests']::text[] = '{}'::jsonb`,
      )).returning({ provenance: companyTransferRuns.containerRef, parts: companyTransferRuns.completedParts });
    if (!claim) return null;
    if (!Array.isArray(claim.parts)) throw conflict("Migration requires rollback.", { runId });
    if (!await matchesJournaledMigrationRows(tx, companyId, claim.provenance)) {
      throw conflict("Migration destination no longer matches its creation checkpoint.", { runId });
    }
    const ref = claim.provenance as {
      skillProvenance?: { skills: unknown[]; folders: unknown[]; refs?: unknown };
      agentProvenance?: Record<string, { sourceSlug?: string }>;
      projectProvenance?: Record<string, { sourceSlug?: string; workspaceRefs?: unknown; workspaces: { id: string }[] }>;
      assetProvenance?: Record<string, { id: string; logo: { id: string } | null; attachment?: { id: string }; sourceAssetId?: string }>;
      routineProvenance?: Record<string, { sourceSlug?: string }>;
      issueProvenance?: { attachmentsCommitted?: boolean };
    };
    const hasCommittedIssues = ref.issueProvenance?.attachmentsCommitted === true;
    if (ref.issueProvenance && !hasCommittedIssues) throw conflict("Migration issue checkpoint requires rollback.", { runId });
    const routinesBySlug = new Map<string, string>();
    for (const [id, entry] of Object.entries(ref.routineProvenance ?? {})) {
      if (typeof entry.sourceSlug !== "string" || !entry.sourceSlug || routinesBySlug.has(entry.sourceSlug)) {
        throw conflict("Migration routine checkpoint requires rollback.", { runId });
      }
      routinesBySlug.set(entry.sourceSlug, id);
    }
    const recordedAssets = Object.entries(ref.assetProvenance ?? {});
    const embeddedAssetIds = new Map<string, string>();
    const verifiedObjects = new Set<string>();
    let hasRecordedLogo = false;
    for (const [key, recorded] of recordedAssets) {
      const validPlacement = recorded.logo ? !hasRecordedLogo && key.startsWith(`${companyId}/assets/companies/`)
        : recorded.attachment ? hasCommittedIssues && key.startsWith(`${companyId}/issues/`)
        : typeof recorded.sourceAssetId === "string" && !!recorded.sourceAssetId && !embeddedAssetIds.has(recorded.sourceAssetId)
          && key.startsWith(`${companyId}/assets/general/`);
      if (!storage || !validPlacement || parseMigrationResource(companyId, key)?.kind !== "object" || !claim.parts.includes(key)) {
        throw conflict("Migration asset checkpoint requires rollback.", { runId });
      }
      const [asset] = await tx.select({ sha256: assets.sha256, byteSize: assets.byteSize }).from(assets)
        .where(and(eq(assets.id, recorded.id), eq(assets.companyId, companyId), eq(assets.objectKey, key)));
      try {
        if (!asset) throw new Error("Migration asset row missing");
        const { stream } = await storage.getObject(companyId, key);
        const hash = createHash("sha256");
        let bytes = 0;
        for await (const chunk of stream) {
          const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          bytes += data.length;
          if (bytes > asset.byteSize) throw new Error("Migration asset size changed");
          hash.update(data);
        }
        if (bytes !== asset.byteSize || hash.digest("hex") !== asset.sha256) throw new Error("Migration asset bytes changed");
      } catch {
        throw conflict("Migration asset no longer matches its checkpoint.", { runId });
      }
      if (recorded.logo) hasRecordedLogo = true;
      if (recorded.sourceAssetId) embeddedAssetIds.set(recorded.sourceAssetId, recorded.id);
      verifiedObjects.add(key);
    }
    const skillRefs = ref.skillProvenance ? new Map<string, string>() : undefined;
    if (ref.skillProvenance && skillRefs) {
      const { skills, folders, refs } = ref.skillProvenance;
      // Older nonempty checkpoints didn't record the importer mapping.
      if (refs === undefined ? skills.length || folders.length : !Array.isArray(refs)) {
        throw conflict("Migration requires rollback.", { runId });
      }
      if (Array.isArray(refs)) {
        const keys = await tx.select({ key: companySkills.key }).from(companySkills).where(eq(companySkills.companyId, companyId));
        const expectedKeys = new Set(keys.map(({ key }) => key));
        for (const pair of refs) {
          if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || typeof pair[1] !== "string"
            || !pair[0] || !expectedKeys.has(pair[1]) || skillRefs.has(pair[0])) {
            throw conflict("Migration skill references no longer match their checkpoint.", { runId });
          }
          skillRefs.set(pair[0], pair[1]);
        }
      }
    }
    const agentIds = new Map<string, string>();
    const ownedAgents = Object.entries(ref.agentProvenance ?? {});
    for (const [id, entry] of ownedAgents) {
      if (!entry.sourceSlug || agentIds.has(entry.sourceSlug)) throw conflict("Migration requires rollback.", { runId });
      agentIds.set(entry.sourceSlug, id);
    }
    const ownedIds = new Set(agentIds.values());
    const filesByAgentId = new Map<string, Map<string, string>>();
    const orphanObjects = new Set<string>();
    for (const part of claim.parts) {
      const resource = typeof part === "string" ? parseMigrationResource(companyId, part) : null;
      if (resource?.kind === "company_skills" && skillRefs) continue;
      if (resource?.kind === "managed_file" && resource.directory.kind === "company_skills" && skillRefs) {
        if (!await matchesJournaledMigrationFile(companyId, resource.directory, resource.relativePath, resource.sha256, resource.identity)) {
          throw conflict("Migration skill files no longer match their checkpoint.", { runId });
        }
        continue;
      }
      if (resource?.kind === "agent_instructions" && ownedIds.has(resource.agentId)) continue;
      if (resource?.kind === "managed_file" && resource.directory.kind === "agent_instructions" && ownedIds.has(resource.directory.agentId)) {
        const files = filesByAgentId.get(resource.directory.agentId) ?? new Map<string, string>();
        if (files.has(resource.relativePath) || !await matchesJournaledMigrationFile(companyId, resource.directory, resource.relativePath, resource.sha256, resource.identity)) {
          throw conflict("Migration instructions no longer match their checkpoint.", { runId });
        }
        files.set(resource.relativePath, resource.sha256);
        filesByAgentId.set(resource.directory.agentId, files);
        continue;
      }
      if (resource?.kind === "object") {
        if (!verifiedObjects.has(resource.objectKey)) orphanObjects.add(resource.objectKey);
        continue;
      }
      throw conflict("Migration requires rollback.", { runId });
    }
    if (orphanObjects.size > 0) {
      if (hasCommittedIssues) throw conflict("Migration issue checkpoint has unexpected storage reservations.", { runId });
      if (!storage) {
        throw conflict("Migration requires rollback.", { runId });
      }
      // Verify the operator before touching uncommitted reserved storage.
      const [owner] = await tx.select({ id: companyMemberships.id }).from(companyMemberships).where(and(
        eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, actorUserId ?? "board"), eq(companyMemberships.membershipRole, "owner"),
        eq(companyMemberships.status, "active"),
      ));
      if (!owner) throw conflict("Migration retry must preserve the provisioned owner.", { runId });
      try {
        // Verify the whole batch before removing any object; verify identity
        // again at deletion. Missing objects are safe to acknowledge on retry.
        const checked = await Promise.all([...orphanObjects].map(async (key) => ({
          key, verified: await verifyMigrationObject(storage, companyId, key, claim.provenance),
        })));
        for (const { key, verified } of checked) {
          if (verified) await verified.storage.deleteObject(companyId, key, verified.ifMatch);
        }
        const [cleared] = await tx.update(companyTransferRuns).set({ completedParts: claim.parts.filter((part) => !orphanObjects.has(part)) })
          .where(applyingDestination(runId, companyId)).returning({ id: companyTransferRuns.id });
        if (!cleared) throw new Error("Migration storage reservations were not cleared");
      } catch {
        throw conflict("Migration storage recovery failed; retry the confirmed request or roll back.", { runId });
      }
    }
    const projectsBySlug = new Map<string, { id: string; workspaceIds: ReadonlyMap<string, string> }>();
    for (const [id, entry] of Object.entries(ref.projectProvenance ?? {})) {
      if (!entry.sourceSlug || projectsBySlug.has(entry.sourceSlug) || !Array.isArray(entry.workspaceRefs)) {
        throw conflict("Migration project checkpoint requires rollback.", { runId });
      }
      const workspaceIds = new Map<string, string>();
      const remainingIds = new Set(entry.workspaces.map((workspace) => workspace.id));
      for (const pair of entry.workspaceRefs) {
        if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || typeof pair[1] !== "string"
          || !pair[0] || workspaceIds.has(pair[0]) || !remainingIds.delete(pair[1])) {
          throw conflict("Migration workspace references no longer match their checkpoint.", { runId });
        }
        workspaceIds.set(pair[0], pair[1]);
      }
      if (remainingIds.size > 0) throw conflict("Migration workspace checkpoint is incomplete.", { runId });
      projectsBySlug.set(entry.sourceSlug, { id, workspaceIds });
    }
    return { agentIds, filesByAgentId, skillRefs, projectsBySlug, routinesBySlug, hasRecordedLogo, embeddedAssetIds, hasCommittedIssues };
  });
}

export function companyMigrationService(portability: Portability, storage?: StorageService) {
  async function prepare(companyId: string, input: CompanyPortabilityExport, newCompanyName: string, collisionStrategy: "rename" | "skip" | "replace") {
    const exported = await portability.exportBundle(companyId, input, { preview: true, rejectUnknownAgentPermissions: true });
    // Export preserves secret binding metadata that is not present in package files.
    const validation = validateMigrationManifest(exported.manifest);
    for (const blob of exported.manifest.blobs ?? []) {
      const file = exported.files[`blobs/${blob.sha256}`];
      if (!/^[a-f0-9]{64}$/.test(blob.sha256) || typeof file !== "object" || file === null || file.encoding !== "base64" || typeof file.data !== "string") {
        validation.errors.push("A declared blob is missing or invalid.");
        continue;
      }
      const bytes = Buffer.from(file.data, "base64");
      if (bytes.toString("base64") !== file.data || bytes.length !== blob.byteSize || createHash("sha256").update(bytes).digest("hex") !== blob.sha256) {
        validation.errors.push("A declared blob failed integrity validation.");
      }
    }
    // The importer checks every blob path, including files omitted from the manifest.
    for (const [path, file] of Object.entries(exported.files)) {
      if (!path.startsWith("blobs/")) continue;
      const sha = path.slice("blobs/".length);
      if (!/^[a-f0-9]{64}$/.test(sha) || typeof file !== "object" || file === null || file.encoding !== "base64" || typeof file.data !== "string"
        || Buffer.from(file.data, "base64").toString("base64") !== file.data
        || createHash("sha256").update(Buffer.from(file.data, "base64")).digest("hex") !== sha) {
        validation.errors.push("An exported blob failed integrity validation.");
      }
    }
    // Invalid references must not reach the import planner.
    const preview = validation.errors.length === 0 ? await portability.previewImport({
      source: { type: "inline", rootPath: exported.rootPath, files: exported.files },
      target: { mode: "new_company", newCompanyName },
      include: input.include,
      collisionStrategy,
    }, { mode: "board_full", planNewCompanyAgentNameCollisions: true }) : null;
    const importErrors = preview?.errors ?? [];
    const safeImportErrors = importErrors.filter((error) => MIGRATION_SAFE_PLAN_ERRORS.has(error));
    if (safeImportErrors.length !== importErrors.length) {
      safeImportErrors.push("Import preview reported errors; inspect the source package.");
    }
    const sourceCounts = {
      agents: exported.manifest.agents.length,
      projects: exported.manifest.projects.length,
      issues: exported.manifest.issues.length,
      skills: exported.manifest.skills.length,
    };
    const plannedCounts = preview ? {
      agents: preview.plan.agentPlans.filter((entry) => entry.action === "create").length,
      projects: preview.plan.projectPlans.filter((entry) => entry.action === "create").length,
      issues: preview.plan.issuePlans.filter((entry) => entry.action === "create").length,
      skills: preview.include.skills || preview.include.agents ? preview.manifest.skills.length : 0,
    } : null;
    const report = {
      dryRun: true as const,
      runKey: migrationRunKey({ sourceCompanyId: companyId, targetName: newCompanyName, collisionStrategy, exportOptions: input, files: exported.files, secretBindings: validation.secretBindings }),
      validation: {
        ...validation,
        // Only expose explicitly allowlisted planner messages, not upstream details.
        errorCount: validation.errors.length + importErrors.length,
        importErrorCount: importErrors.length,
        errors: [...validation.errors, ...safeImportErrors],
        warningCounts: { export: exported.warnings.length, import: preview?.warnings.length ?? 0 },
        importPreviewSkipped: preview === null,
      },
      sourceCounts,
      plannedCounts,
      counts: plannedCounts,
    };
    return { exported, report };
  }

  return {
    async apply(db: Db, companyId: string, input: CompanyPortabilityExport, newCompanyName: string, collisionStrategy: "rename" | "skip" | "replace", actorUserId: string | null, approvedRunKey: string) {
      const { exported, report } = await prepare(companyId, input, newCompanyName, collisionStrategy);
      if (approvedRunKey !== report.runKey) throw conflict("Migration input changed; obtain and approve a new dry-run report.");
      if (report.validation.errorCount > 0) throw unprocessable("Migration validation failed; run a dry-run for the report.");
      if (report.validation.secretBindings.some((binding) => binding.requirement === "required")) {
        throw unprocessable("Migration cannot apply while required secret bindings are unresolved.");
      }
      const ledger = companyTransferRunService;
      const { run, alreadyCompleted } = await ledger.resumeOrCreateMigration(db, companyId, report.runKey, { retryAfterRollback: true });
      const response = { ...report, runId: run.id, dryRun: false as const };
      if (alreadyCompleted) {
        const createdCounts = countJournaledMigrationEntities(run.containerRef);
        return { ...response, counts: createdCounts, createdCounts, status: "completed", resume: "already_completed" };
      }
      const resumeDestination = run.status === "failed" ? run.companyId : null;
      const checkpoint = resumeDestination
        ? await claimMigrationAtDestinationCheckpoint(db, run.id, companyId, resumeDestination, actorUserId, storage)
        : null;
      if (resumeDestination ? !checkpoint : !await ledger.claimApply(db, run.id)) {
        throw conflict("Migration is active or requires recovery.", { runId: run.id });
      }
      try {
        await portability.importBundle({
          source: { type: "inline", rootPath: exported.rootPath, files: exported.files },
          target: { mode: "new_company", newCompanyName }, include: input.include, collisionStrategy,
        }, actorUserId, {
          mode: "board_full", pauseAutomations: true, transferRunId: run.id, sourceCompanyId: companyId,
          resumeMigrationDestinationId: resumeDestination ?? undefined,
          resumeMigrationCheckpoint: checkpoint ?? undefined,
        });
        const recorded = await ledger.getRun(db, run.id);
        if (!recorded) throw new Error("Migration provenance missing");
        const createdCounts = countJournaledMigrationEntities(recorded.containerRef);
        if (!await ledger.complete(db, run.id)) throw new Error("Migration settlement rejected");
        return { ...response, counts: createdCounts, createdCounts, status: "completed" };
      } catch {
        await ledger.releaseApplyClaim(db, run.id, "migration apply failed");
        throw conflict("Migration apply failed; inspect its status and recover the destination before retrying.", { runId: run.id });
      }
    },
    async dryRun(companyId: string, input: CompanyPortabilityExport, newCompanyName: string, collisionStrategy: "rename" | "skip" | "replace" = "rename") {
      return (await prepare(companyId, input, newCompanyName, collisionStrategy)).report;
    },
  };
}
