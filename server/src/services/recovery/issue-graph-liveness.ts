import { getAgentWorkEligibility, isAgentInvokable, type IssueReviewPolicy } from "@myrmidon/shared";
import { isBlockerOpen } from "../../myrmidon/blocker-resolved.js";
import { parseIssueExecutionState, pendingReviewEscalationTarget } from "../issue-execution-policy.js";
import { buildIssueGraphLivenessIncidentKey } from "./origins.js";

export const UNASSIGNED_BLOCKED_ISSUE_ATTENTION_THRESHOLD_MS = 30 * 60 * 1000;

export type IssueLivenessSeverity = "warning" | "critical";

export type IssueLivenessState =
  | "blocked_by_unassigned_issue"
  | "unassigned_blocked_issue_overdue"
  | "blocked_by_assigned_backlog_issue"
  | "blocked_by_uninvokable_assignee"
  | "blocked_by_cancelled_issue"
  | "invalid_review_participant"
  | "in_review_without_action_path";

export interface IssueLivenessIssueInput {
  conversationAgentId?: string | null;
  conversationUserId?: string | null;
  conversationState?: string | null;
  id: string;
  companyId: string;
  identifier: string | null;
  title: string;
  status: string;
  createdAt?: Date | string | null;
  updatedAt?: Date | string | null;
  statusUpdatedAt?: Date | string | null;
  blockedTransitionAt?: Date | string | null;
  projectId?: string | null;
  goalId?: string | null;
  parentId?: string | null;
  assigneeAgentId?: string | null;
  assigneeUserId?: string | null;
  createdByAgentId?: string | null;
  createdByUserId?: string | null;
  executionPolicy?: Record<string, unknown> | null;
  executionState?: Record<string, unknown> | null;
  monitorNextCheckAt?: Date | string | null;
  monitorAttemptCount?: number | null;
  // myrmidon(HUMAN-REVIEW-WAIT): the review policy and the human owner are the
  // facts that make "a human is reviewing this" a legal waiting state.
  reviewPolicy?: IssueReviewPolicy | null;
  responsibleUserId?: string | null;
}

export interface IssueLivenessRelationInput {
  companyId: string;
  blockerIssueId: string;
  blockedIssueId: string;
}

export interface IssueLivenessAgentInput {
  id: string;
  companyId: string;
  name: string;
  role: string;
  title?: string | null;
  status: string;
  reportsTo?: string | null;
}

export interface IssueLivenessExecutionPathInput {
  id?: string | null;
  companyId: string;
  issueId: string | null;
  agentId?: string | null;
  status: string;
  createdAt?: Date | string | null;
}

export interface IssueLivenessWaitingPathInput {
  id?: string | null;
  companyId: string;
  issueId: string;
  status: string;
  createdAt?: Date | string | null;
}

export type IssueReviewPathFactKind =
  | "execution_participant"
  | "interaction"
  | "approval"
  | "monitor"
  | "human_reviewer"
  | "active_run"
  | "queued_wake"
  | "recovery"
  // myrmidon(OPE-10045): an approval recorded before the PR merged.
  | "approved_pending_merge";

export interface IssueReviewPathFact {
  kind: IssueReviewPathFactKind;
  ref: string | null;
  agentId: string | null;
  userId: string | null;
  since: Date | string | null;
}

export interface IssueLivenessDependencyPathEntry {
  issueId: string;
  identifier: string | null;
  title: string;
  status: string;
  blockedTransitionAt: Date | string | null;
}

export type IssueLivenessOwnerCandidateReason =
  | "stalled_blocker_assignee"
  | "assignee_reporting_chain"
  | "creator_reporting_chain"
  | "root_agent"
  | "ordered_invokable_fallback";

export interface IssueLivenessOwnerCandidate {
  agentId: string;
  reason: IssueLivenessOwnerCandidateReason;
  sourceIssueId: string;
}

export interface IssueLivenessFinding {
  issueId: string;
  companyId: string;
  identifier: string | null;
  state: IssueLivenessState;
  severity: IssueLivenessSeverity;
  reason: string;
  dependencyPath: IssueLivenessDependencyPathEntry[];
  recoveryIssueId: string;
  recommendedOwnerAgentId: string | null;
  recommendedOwnerCandidateAgentIds: string[];
  recommendedOwnerCandidates: IssueLivenessOwnerCandidate[];
  recommendedAction: string;
  incidentKey: string;
}

export interface IssueGraphLivenessInput {
  issues: IssueLivenessIssueInput[];
  relations: IssueLivenessRelationInput[];
  agents: IssueLivenessAgentInput[];
  activeRuns?: IssueLivenessExecutionPathInput[];
  queuedWakeRequests?: IssueLivenessExecutionPathInput[];
  pendingInteractions?: IssueLivenessWaitingPathInput[];
  pendingApprovals?: IssueLivenessWaitingPathInput[];
  openRecoveryIssues?: IssueLivenessWaitingPathInput[];
  now?: Date | string;
}

function issueLabel(issue: IssueLivenessIssueInput) {
  return issue.identifier ?? issue.id;
}

function pathEntry(issue: IssueLivenessIssueInput): IssueLivenessDependencyPathEntry {
  return {
    issueId: issue.id,
    identifier: issue.identifier,
    title: issue.title,
    status: issue.status,
    blockedTransitionAt: (issue.blockedTransitionAt ?? issue.updatedAt ?? issue.createdAt)
      ? new Date(readDateMs(issue.blockedTransitionAt ?? issue.updatedAt ?? issue.createdAt)!)
      : null,
  };
}

function isInvokableAgent(
  agent: IssueLivenessAgentInput | null | undefined,
  agentsById: Map<string, IssueLivenessAgentInput>,
) {
  return Boolean(agent && isAgentInvokable({ agent, agents: [...agentsById.values()] }));
}

function hasActiveExecutionPath(
  companyId: string,
  issueId: string,
  activeRuns: IssueLivenessExecutionPathInput[],
  queuedWakeRequests: IssueLivenessExecutionPathInput[],
) {
  return [...activeRuns, ...queuedWakeRequests].some(
    (entry) => entry.companyId === companyId && entry.issueId === issueId,
  );
}

function hasWaitingPath(
  companyId: string,
  issueId: string,
  waitingPaths: IssueLivenessWaitingPathInput[],
) {
  return waitingPaths.some((entry) => entry.companyId === companyId && entry.issueId === issueId);
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function readPositiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

function readDateMs(value: unknown): number | null {
  if (!(typeof value === "string" || value instanceof Date)) return null;
  const date = value instanceof Date ? value : new Date(value);
  const time = date.getTime();
  return Number.isNaN(time) ? null : time;
}

function monitorFromIssue(issue: IssueLivenessIssueInput) {
  const policyMonitor = readRecord(readRecord(issue.executionPolicy)?.monitor);
  const stateMonitor = readRecord(readRecord(issue.executionState)?.monitor);
  return { policyMonitor, stateMonitor };
}

export function hasScheduledIssueMonitorPath(issue: IssueLivenessIssueInput, now: Date | string | number) {
  const nowMs = typeof now === "number" ? now : readDateMs(now) ?? Date.now();
  const nextCheckAtMs = readDateMs(issue.monitorNextCheckAt);
  if (nextCheckAtMs === null || nextCheckAtMs <= nowMs) return false;

  const { policyMonitor, stateMonitor } = monitorFromIssue(issue);
  const timeoutAtMs = readDateMs(policyMonitor?.timeoutAt ?? stateMonitor?.timeoutAt);
  if (timeoutAtMs !== null && timeoutAtMs <= nowMs) return false;

  const maxAttempts = readPositiveInteger(policyMonitor?.maxAttempts ?? stateMonitor?.maxAttempts);
  const stateAttemptCount = readPositiveInteger(stateMonitor?.attemptCount) ?? 0;
  const attemptCount = issue.monitorAttemptCount ?? stateAttemptCount;
  if (maxAttempts !== null && attemptCount >= maxAttempts) return false;

  return true;
}

export function classifyIssueReviewPaths(
  input: IssueGraphLivenessInput,
  issue: IssueLivenessIssueInput,
): IssueReviewPathFact[] {
  if (issue.status !== "in_review") return [];
  const nowMs = readDateMs(input.now ?? new Date()) ?? Date.now();
  const agentsById = new Map(input.agents.map((agent) => [agent.id, agent]));
  const paths: IssueReviewPathFact[] = [];
  if (issue.conversationAgentId && issue.conversationUserId && issue.conversationState === "waiting") {
    return [{ kind: "human_reviewer", ref: issue.conversationUserId, userId: issue.conversationUserId, agentId: null, since: null }];
  }

  if (issue.assigneeUserId) {
    paths.push({
      kind: "human_reviewer",
      ref: issue.assigneeUserId,
      agentId: null,
      userId: issue.assigneeUserId,
      since: null,
    });
  }

  // myrmidon(HUMAN-REVIEW-WAIT): `reviewPolicy: "human_only"` is the declaration
  // that the next verdict must come from a person (the owner or a non-agent
  // reviewer) even while the assignee stays an agent. Without this fact such a
  // review reads as "stalled": every finished run re-armed an
  // `issue_review_path_lost` wake and the executor woke every few minutes to
  // repeat "waiting for the owner" (a human-only review on a board, 05.10). A human comment
  // or attachment still wakes the assignee through the normal comment-wake
  // path, so the review wait is silent until a person answers.
  if (issue.reviewPolicy === "human_only") {
    const waitingUserId =
      issue.responsibleUserId ?? issue.createdByUserId ?? null;
    paths.push({
      kind: "human_reviewer",
      ref: waitingUserId,
      agentId: null,
      userId: waitingUserId,
      since: null,
    });
  }

  const participant = readPendingReviewParticipant(issue.executionState);
  const participantAgentId = readPrincipalAgentId(participant);
  if (participantAgentId) {
    const participantAgent = agentsById.get(participantAgentId);
    if (participantAgent?.companyId === issue.companyId && isInvokableAgent(participantAgent, agentsById)) {
      paths.push({
        kind: "execution_participant",
        ref: participantAgentId,
        agentId: participantAgentId,
        userId: null,
        since: null,
      });
    }
  } else if (principalIsResolvableUser(participant)) {
    const userId = (participant as Record<string, unknown>).userId as string;
    paths.push({
      kind: "execution_participant",
      ref: userId,
      agentId: null,
      userId,
      since: null,
    });
  }

  if (hasScheduledIssueMonitorPath(issue, nowMs)) {
    paths.push({ kind: "monitor", ref: null, agentId: issue.assigneeAgentId ?? null, userId: null, since: null });
  }

  // myrmidon(OPE-10045): the reviewer approved the last stage while the PR
  // was still open. The decision is recorded and the PR sync closes the task
  // after the merge, so the review is waiting on the merge, not stalled.
  const lastDecisionId = issue.executionState?.lastDecisionId;
  if (
    issue.executionState?.status === "completed" &&
    issue.executionState?.lastDecisionOutcome === "approved"
  ) {
    paths.push({
      kind: "approved_pending_merge",
      ref: typeof lastDecisionId === "string" ? lastDecisionId : null,
      agentId: null,
      userId: null,
      since: null,
    });
  }

  const appendExecutionPaths = (
    entries: IssueLivenessExecutionPathInput[],
    kind: "active_run" | "queued_wake",
  ) => {
    for (const entry of entries) {
      if (entry.companyId !== issue.companyId || entry.issueId !== issue.id) continue;
      paths.push({
        kind,
        ref: entry.id ?? null,
        agentId: entry.agentId ?? null,
        userId: null,
        since: entry.createdAt ?? null,
      });
    }
  };
  appendExecutionPaths(input.activeRuns ?? [], "active_run");
  appendExecutionPaths(input.queuedWakeRequests ?? [], "queued_wake");

  const appendWaitingPaths = (
    entries: IssueLivenessWaitingPathInput[],
    kind: "interaction" | "approval" | "recovery",
  ) => {
    for (const entry of entries) {
      if (entry.companyId !== issue.companyId || entry.issueId !== issue.id) continue;
      paths.push({
        kind,
        ref: entry.id ?? null,
        agentId: null,
        userId: null,
        since: entry.createdAt ?? null,
      });
    }
  };
  appendWaitingPaths(input.pendingInteractions ?? [], "interaction");
  appendWaitingPaths(input.pendingApprovals ?? [], "approval");
  appendWaitingPaths(input.openRecoveryIssues ?? [], "recovery");

  return paths;
}

function readPendingReviewParticipant(state: IssueLivenessIssueInput["executionState"]): unknown {
  if (state?.status !== "pending") return null;
  return pendingReviewEscalationTarget(parseIssueExecutionState(state)) ?? state.currentParticipant;
}

function readPrincipalAgentId(principal: unknown): string | null {
  if (!principal || typeof principal !== "object") return null;
  const value = principal as Record<string, unknown>;
  return value.type === "agent" && typeof value.agentId === "string" && value.agentId.length > 0
    ? value.agentId
    : null;
}

function principalIsResolvableUser(principal: unknown): boolean {
  if (!principal || typeof principal !== "object") return false;
  const value = principal as Record<string, unknown>;
  return value.type === "user" && typeof value.userId === "string" && value.userId.length > 0;
}

function addOwnerCandidate(
  candidates: IssueLivenessOwnerCandidate[],
  seen: Set<string>,
  agentsById: Map<string, IssueLivenessAgentInput>,
  companyId: string,
  agentId: string | null | undefined,
  reason: IssueLivenessOwnerCandidateReason,
  sourceIssueId: string,
) {
  if (!agentId || seen.has(agentId)) return;
  const agent = agentsById.get(agentId);
  if (!agent || agent.companyId !== companyId || !isInvokableAgent(agent, agentsById)) return;
  seen.add(agentId);
  candidates.push({ agentId, reason, sourceIssueId });
}

function addAgentChainCandidates(
  candidates: IssueLivenessOwnerCandidate[],
  seen: Set<string>,
  startAgentId: string | null | undefined,
  agentsById: Map<string, IssueLivenessAgentInput>,
  companyId: string,
  reason: IssueLivenessOwnerCandidateReason,
  sourceIssueId: string,
) {
  const chainSeen = new Set<string>();
  let current = startAgentId ? agentsById.get(startAgentId) : null;

  while (current?.reportsTo) {
    if (chainSeen.has(current.reportsTo)) break;
    chainSeen.add(current.reportsTo);
    const manager = agentsById.get(current.reportsTo);
    if (!manager || manager.companyId !== companyId) break;
    addOwnerCandidate(candidates, seen, agentsById, companyId, manager.id, reason, sourceIssueId);
    current = manager;
  }
}

function orderedInvokableAgents(
  agents: IssueLivenessAgentInput[],
  agentsById: Map<string, IssueLivenessAgentInput>,
  companyId: string,
) {
  return agents
    .filter((agent) => agent.companyId === companyId && isInvokableAgent(agent, agentsById))
    .sort((left, right) => left.id.localeCompare(right.id));
}

function ownerCandidatesForRecoveryIssue(
  issue: IssueLivenessIssueInput,
  agents: IssueLivenessAgentInput[],
  agentsById: Map<string, IssueLivenessAgentInput>,
  options: {
    includeStalledAssignee?: boolean;
  } = {},
) {
  const candidates: IssueLivenessOwnerCandidate[] = [];
  const seen = new Set<string>();

  if (options.includeStalledAssignee && issue.status !== "cancelled" && issue.status !== "done") {
    addOwnerCandidate(
      candidates,
      seen,
      agentsById,
      issue.companyId,
      issue.assigneeAgentId,
      "stalled_blocker_assignee",
      issue.id,
    );
  }

  addAgentChainCandidates(
    candidates,
    seen,
    issue.assigneeAgentId,
    agentsById,
    issue.companyId,
    "assignee_reporting_chain",
    issue.id,
  );
  addAgentChainCandidates(
    candidates,
    seen,
    issue.createdByAgentId,
    agentsById,
    issue.companyId,
    "creator_reporting_chain",
    issue.id,
  );

  const invokableAgents = orderedInvokableAgents(agents, agentsById, issue.companyId);
  for (const agent of invokableAgents) {
    if (!agent.reportsTo) {
      addOwnerCandidate(candidates, seen, agentsById, issue.companyId, agent.id, "root_agent", issue.id);
    }
  }
  for (const agent of invokableAgents) {
    addOwnerCandidate(
      candidates,
      seen,
      agentsById,
      issue.companyId,
      agent.id,
      "ordered_invokable_fallback",
      issue.id,
    );
  }

  return candidates;
}

function incidentKey(input: {
  companyId: string;
  issueId: string;
  state: IssueLivenessState;
  blockerIssueId?: string | null;
  participantAgentId?: string | null;
}) {
  return buildIssueGraphLivenessIncidentKey(input);
}

function finding(input: {
  issue: IssueLivenessIssueInput;
  state: IssueLivenessState;
  severity?: IssueLivenessSeverity;
  reason: string;
  dependencyPath: IssueLivenessIssueInput[];
  recoveryIssue: IssueLivenessIssueInput;
  recommendedOwnerCandidateAgentIds: string[];
  recommendedOwnerCandidates: IssueLivenessOwnerCandidate[];
  recommendedAction: string;
  blockerIssueId?: string | null;
  participantAgentId?: string | null;
}): IssueLivenessFinding {
  return {
    issueId: input.issue.id,
    companyId: input.issue.companyId,
    identifier: input.issue.identifier,
    state: input.state,
    severity: input.severity ?? "critical",
    reason: input.reason,
    dependencyPath: input.dependencyPath.map(pathEntry),
    recoveryIssueId: input.recoveryIssue.id,
    recommendedOwnerAgentId: input.recommendedOwnerCandidateAgentIds[0] ?? null,
    recommendedOwnerCandidateAgentIds: input.recommendedOwnerCandidateAgentIds,
    recommendedOwnerCandidates: input.recommendedOwnerCandidates,
    recommendedAction: input.recommendedAction,
    incidentKey: incidentKey({
      companyId: input.issue.companyId,
      issueId: input.issue.id,
      state: input.state,
      blockerIssueId: input.blockerIssueId,
      participantAgentId: input.participantAgentId,
    }),
  };
}

export function classifyIssueGraphLiveness(input: IssueGraphLivenessInput): IssueLivenessFinding[] {
  const nowMs = readDateMs(input.now ?? new Date()) ?? Date.now();
  const issuesById = new Map(input.issues.map((issue) => [issue.id, issue]));
  const agentsById = new Map(input.agents.map((agent) => [agent.id, agent]));
  const blockersByBlockedIssueId = new Map<string, IssueLivenessRelationInput[]>();
  const unresolvedBlockers = new Set<string>();
  const findings: IssueLivenessFinding[] = [];
  const activeRuns = input.activeRuns ?? [];
  const queuedWakeRequests = input.queuedWakeRequests ?? [];
  const pendingInteractions = input.pendingInteractions ?? [];
  const pendingApprovals = input.pendingApprovals ?? [];
  const openRecoveryIssues = input.openRecoveryIssues ?? [];

  for (const relation of input.relations) {
    const list = blockersByBlockedIssueId.get(relation.blockedIssueId) ?? [];
    list.push(relation);
    blockersByBlockedIssueId.set(relation.blockedIssueId, list);

    const blocker = issuesById.get(relation.blockerIssueId);
    const blocked = issuesById.get(relation.blockedIssueId);
    if (
      blocker &&
      blocked &&
      blocker.companyId === relation.companyId &&
      blocked.companyId === relation.companyId &&
      isBlockerOpen(blocker.status) &&
      blocked.status === "blocked"
    ) {
      unresolvedBlockers.add(blocker.id);
    }
  }

  for (const relations of blockersByBlockedIssueId.values()) {
    relations.sort((left, right) => {
      const leftIssue = issuesById.get(left.blockerIssueId);
      const rightIssue = issuesById.get(right.blockerIssueId);
      const leftLabel = leftIssue ? issueLabel(leftIssue) : left.blockerIssueId;
      const rightLabel = rightIssue ? issueLabel(rightIssue) : right.blockerIssueId;
      return leftLabel.localeCompare(rightLabel);
    });
  }

  function hasExplicitWaitingPath(issue: IssueLivenessIssueInput) {
    return Boolean(issue.assigneeUserId) ||
      hasScheduledIssueMonitorPath(issue, nowMs) ||
      hasActiveExecutionPath(issue.companyId, issue.id, activeRuns, queuedWakeRequests) ||
      hasWaitingPath(issue.companyId, issue.id, pendingInteractions) ||
      hasWaitingPath(issue.companyId, issue.id, pendingApprovals) ||
      hasWaitingPath(issue.companyId, issue.id, openRecoveryIssues);
  }

  for (const issue of input.issues) {
    if (issue.status !== "blocked") continue;
    const blockedSinceMs = readDateMs(
      issue.blockedTransitionAt ?? issue.updatedAt ?? issue.createdAt,
    );
    if (
      issue.assigneeAgentId ||
      issue.assigneeUserId ||
      blockedSinceMs == null ||
      nowMs - blockedSinceMs <
        UNASSIGNED_BLOCKED_ISSUE_ATTENTION_THRESHOLD_MS ||
      hasScheduledIssueMonitorPath(issue, nowMs) ||
      hasActiveExecutionPath(issue.companyId, issue.id, activeRuns, queuedWakeRequests) ||
      hasWaitingPath(issue.companyId, issue.id, pendingInteractions) ||
      hasWaitingPath(issue.companyId, issue.id, pendingApprovals) ||
      (issue.parentId != null && hasWaitingPath(issue.companyId, issue.parentId, openRecoveryIssues))
    ) {
      continue;
    }
    const ownerCandidates = ownerCandidatesForRecoveryIssue(issue, input.agents, agentsById, {
      includeStalledAssignee: true,
    });
    findings.push(finding({
      issue,
      state: "unassigned_blocked_issue_overdue",
      reason: `${issueLabel(issue)} has remained blocked without an assignee for at least 30 minutes.`,
      dependencyPath: [issue],
      recoveryIssue: issue,
      recommendedOwnerCandidateAgentIds: ownerCandidates.map((candidate) => candidate.agentId),
      recommendedOwnerCandidates: ownerCandidates,
      recommendedAction: `Assign ${issueLabel(issue)} to an owner who can unblock it, or record an explicit waiting path.`,
      blockerIssueId: issue.id,
    }));
  }

  function reviewFinding(
    source: IssueLivenessIssueInput,
    reviewIssue: IssueLivenessIssueInput,
    dependencyPath: IssueLivenessIssueInput[],
  ): IssueLivenessFinding | null {
    if (reviewIssue.status !== "in_review") return null;
    if (classifyIssueReviewPaths(input, reviewIssue).length > 0) return null;

    const ownerCandidates = ownerCandidatesForRecoveryIssue(reviewIssue, input.agents, agentsById, {
      includeStalledAssignee: true,
    });

    const hasPendingExecutionState = reviewIssue.executionState?.status === "pending";
    const participant = readPendingReviewParticipant(reviewIssue.executionState);
    const participantAgentId = readPrincipalAgentId(participant);
    if (participantAgentId) {
      const participantAgent = agentsById.get(participantAgentId);
      if (isInvokableAgent(participantAgent, agentsById) && participantAgent?.companyId === reviewIssue.companyId) return null;

      return finding({
        issue: source,
        state: "invalid_review_participant",
        reason: participantAgent
          ? `${issueLabel(reviewIssue)} is in review, but current participant agent is ${participantAgent.status}.`
          : `${issueLabel(reviewIssue)} is in review, but current participant agent cannot be resolved.`,
        dependencyPath,
        recoveryIssue: reviewIssue,
        recommendedOwnerCandidateAgentIds: ownerCandidates.map((candidate) => candidate.agentId),
        recommendedOwnerCandidates: ownerCandidates,
        recommendedAction:
          `Repair ${issueLabel(reviewIssue)}'s review participant or return the issue to an active assignee with a clear change request.`,
        participantAgentId,
      });
    }

    if (principalIsResolvableUser(participant)) return null;

    if (hasPendingExecutionState) {
      return finding({
        issue: source,
        state: "invalid_review_participant",
        reason: `${issueLabel(reviewIssue)} is in review, but its current participant cannot be resolved.`,
        dependencyPath,
        recoveryIssue: reviewIssue,
        recommendedOwnerCandidateAgentIds: ownerCandidates.map((candidate) => candidate.agentId),
        recommendedOwnerCandidates: ownerCandidates,
        recommendedAction:
          `Repair ${issueLabel(reviewIssue)}'s review participant or return the issue to an active assignee with a clear change request.`,
      });
    }

    if (!reviewIssue.assigneeAgentId || reviewIssue.assigneeUserId) return null;

    return finding({
      issue: source,
      state: "in_review_without_action_path",
      reason: `${issueLabel(reviewIssue)} is in review with an agent assignee but no participant, interaction, approval, user owner, wake, active run, or recovery issue owning the next action.`,
      dependencyPath,
      recoveryIssue: reviewIssue,
      recommendedOwnerCandidateAgentIds: ownerCandidates.map((candidate) => candidate.agentId),
      recommendedOwnerCandidates: ownerCandidates,
      recommendedAction:
        `Review ${issueLabel(reviewIssue)} and make the next action explicit: add a reviewer/interaction, return it to active work with a change request, mark it done if accepted, or open a bounded recovery issue.`,
      blockerIssueId: reviewIssue.id,
    });
  }

  function blockedFindingForLeaf(
    source: IssueLivenessIssueInput,
    blocker: IssueLivenessIssueInput,
    dependencyPath: IssueLivenessIssueInput[],
  ): IssueLivenessFinding | null {
    const ownerCandidates = ownerCandidatesForRecoveryIssue(blocker, input.agents, agentsById, {
      includeStalledAssignee: true,
    });

    if (blocker.status === "cancelled") {
      return finding({
        issue: source,
        state: "blocked_by_cancelled_issue",
        reason: `${issueLabel(source)} is still blocked by cancelled issue ${issueLabel(blocker)}.`,
        dependencyPath,
        recoveryIssue: blocker,
        recommendedOwnerCandidateAgentIds: ownerCandidates.map((candidate) => candidate.agentId),
        recommendedOwnerCandidates: ownerCandidates,
        recommendedAction:
          `Inspect ${issueLabel(blocker)} and either remove it from ${issueLabel(source)}'s blockers or replace it with an actionable unblock issue.`,
        blockerIssueId: blocker.id,
      });
    }

    if (hasExplicitWaitingPath(blocker)) return null;

    if (blocker.status === "in_review") {
      return reviewFinding(source, blocker, dependencyPath);
    }

    if (blocker.status === "backlog" && blocker.assigneeAgentId) {
      return finding({
        issue: source,
        state: "blocked_by_assigned_backlog_issue",
        reason: `${issueLabel(source)} is blocked by assigned backlog issue ${issueLabel(blocker)} with no wake, active run, human owner, interaction, approval, monitor, or recovery issue owning the next action.`,
        dependencyPath,
        recoveryIssue: blocker,
        recommendedOwnerCandidateAgentIds: ownerCandidates.map((candidate) => candidate.agentId),
        recommendedOwnerCandidates: ownerCandidates,
        recommendedAction:
          `Review ${issueLabel(blocker)} and either move it to todo so the assignee wakes, assign a human owner or interaction if it is intentionally parked, or remove it from ${issueLabel(source)}'s blockers if it is no longer required.`,
        blockerIssueId: blocker.id,
      });
    }

    if (!blocker.assigneeAgentId && !blocker.assigneeUserId) {
      return finding({
        issue: source,
        state: "blocked_by_unassigned_issue",
        reason: `${issueLabel(source)} is blocked by unassigned issue ${issueLabel(blocker)} with no user owner.`,
        dependencyPath,
        recoveryIssue: blocker,
        recommendedOwnerCandidateAgentIds: ownerCandidates.map((candidate) => candidate.agentId),
        recommendedOwnerCandidates: ownerCandidates,
        recommendedAction:
          `Assign ${issueLabel(blocker)} to an owner who can complete it, or remove it from ${issueLabel(source)}'s blockers if it is no longer required.`,
        blockerIssueId: blocker.id,
      });
    }

    if (!blocker.assigneeAgentId) return null;

    const blockerAgent = agentsById.get(blocker.assigneeAgentId);
    const blockerEligibility = blockerAgent
      ? getAgentWorkEligibility({ agent: blockerAgent, agents: input.agents })
      : null;
    if (!blockerAgent || blockerAgent.companyId !== source.companyId || !blockerEligibility?.invokable) {
      return finding({
        issue: source,
        state: "blocked_by_uninvokable_assignee",
        reason: blockerAgent
          ? `${issueLabel(source)} is blocked by ${issueLabel(blocker)}, but its assignee is ${blockerEligibility?.invokabilityReason === "invalid_org_chain" ? "in an invalid org chain" : blockerAgent.status}.`
          : `${issueLabel(source)} is blocked by ${issueLabel(blocker)}, but its assignee no longer exists.`,
        dependencyPath,
        recoveryIssue: blocker,
        recommendedOwnerCandidateAgentIds: ownerCandidates.map((candidate) => candidate.agentId),
        recommendedOwnerCandidates: ownerCandidates,
        recommendedAction:
          `Review ${issueLabel(blocker)} and assign it to an active owner or replace the blocker with an actionable issue.`,
        blockerIssueId: blocker.id,
      });
    }

    return null;
  }

  function firstBlockedChainFinding(
    source: IssueLivenessIssueInput,
    current: IssueLivenessIssueInput,
    dependencyPath: IssueLivenessIssueInput[],
    seen: Set<string>,
  ): IssueLivenessFinding | null {
    if (seen.has(current.id)) return null;
    seen.add(current.id);

    const relations = blockersByBlockedIssueId.get(current.id) ?? [];
    for (const relation of relations) {
      if (relation.companyId !== current.companyId || relation.companyId !== source.companyId) continue;
      const blocker = issuesById.get(relation.blockerIssueId);
      if (!blocker || blocker.companyId !== source.companyId || blocker.status === "done") continue;
      // Intentionally NOT isBlockerResolved: this walk is what reports
      // blocked_by_cancelled_issue for a task that is already `blocked` on a
      // cancelled blocker (a legacy hold nobody lifted); skipping cancelled
      // here would hide exactly that finding.
      const path = [...dependencyPath, blocker];

      if (blocker.status === "blocked") {
        const nested = firstBlockedChainFinding(source, blocker, path, new Set(seen));
        if (nested) return nested;
        if (hasExplicitWaitingPath(blocker)) continue;
      }

      const leafFinding = blockedFindingForLeaf(source, blocker, path);
      if (leafFinding) return leafFinding;
    }

    return null;
  }

  for (const issue of input.issues) {
    const hasUnresolvedBlockerEdge = (blockersByBlockedIssueId.get(issue.id) ?? []).some((relation) => {
      if (relation.companyId !== issue.companyId) return false;
      const blocker = issuesById.get(relation.blockerIssueId);
      return Boolean(blocker && blocker.companyId === issue.companyId && isBlockerOpen(blocker.status));
    });
    const shouldInspectBlockedChain = issue.status === "blocked" || (
      issue.status !== "done" &&
      issue.status !== "cancelled" &&
      Boolean(issue.assigneeAgentId) &&
      hasUnresolvedBlockerEdge
    );

    let chainFinding: IssueLivenessFinding | null = null;
    if (shouldInspectBlockedChain) {
      if (unresolvedBlockers.has(issue.id)) continue;
      chainFinding = firstBlockedChainFinding(issue, issue, [issue], new Set());
      if (chainFinding) findings.push(chainFinding);
    }

    if (issue.status === "in_review" && !chainFinding && !unresolvedBlockers.has(issue.id)) {
      const review = reviewFinding(issue, issue, [issue]);
      if (review) findings.push(review);
    }
  }

  return findings;
}
