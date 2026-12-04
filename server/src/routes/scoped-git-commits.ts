import { Router } from "express";
import type { Db } from "@myrmidon/db";
import { forbidden, notFound } from "../errors.js";
import { createScopedGitCommitService, scopedGitRunId } from "../services/scoped-git-checkouts.js";
import { logActivity } from "../services/activity-log.js";
import { assertCompanyAccess, assertInstanceAdmin, getActorInfo } from "./authz.js";

export function scopedGitCommitRoutes(db: Db, root: string) {
  const router = Router();
  const commit = createScopedGitCommitService(db, root);

  router.post("/companies/:companyId/runs/:runId/scoped-git-commits", async (req, res) => {
    assertInstanceAdmin(req);
    if (req.actor.source !== "session") throw forbidden("Operator session required");
    const { companyId, runId } = req.params;
    assertCompanyAccess(req, companyId);
    if (!scopedGitRunId.safeParse(runId).success) throw notFound("Run not found");

    const { commitSha } = await commit(companyId, runId, req.body);
    const { actorType, actorId } = getActorInfo(req);
    await logActivity(db, {
      companyId, actorType, actorId, action: "scoped_git.commit_created",
      entityType: "heartbeat_run", entityId: runId, details: { commitSha },
    });
    res.set("Cache-Control", "no-store").status(201).json({ commitSha });
  });
  return router;
}