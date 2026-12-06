import { randomUUID } from "node:crypto";
import type {
  IssueExecutionDecision,
  IssueExecutionMonitorClearReason,
  IssueExecutionMonitorPolicy,
  IssueExecutionMonitorState,
  IssueExecutionPolicy,
  IssueExecutionStage,
  IssueExecutionStagePrincipal,
  IssueExecutionState,
  IssueMonitorScheduledBy,
} from "@myrmidon/shared";
import { issueExecutionPolicySchema, issueExecutionStateSchema } from "@myrmidon/shared";
import { unprocessable } from "../errors.js";
import { isReleaseTask } from "../myrmidon/task-pr-sync/policy.js";
import { normaliseReleasePrefix } from "../myrmidon/release-membership.js";

type AssigneeLike = {
  assigneeAgentId?: string | null;
  assigneeUserId?: string | null;
};

type IssueLike = AssigneeLike & {
  id?: string;
  status: string;
  title?: string | null;
  labels?: readonly (string | { name: string })[];
  workProducts?: readonly { type: string; status: string }[];
  hasCurrentReleaseEvidence?: boolean;
  projectId?: string | null;
  casteKey?: string | null;
  reviewEscalationPolicy?: ReviewEscalationPolicyLike | null;
  reviewEscalationParticipants?: Partial<Record<"lead" | "architect" | "secondary_reviewer", ReviewEscalationParticipant | null>>;
  responsibleUserId?: string | null;
  createdByUserId?: string | null;
  /**
   * myrmidon(OPE-9031): ordered agent ids that receive the stage when review
   * rounds run out and no `reviewEscalationPolicy` is configured (reviewer's
   * managers upward, project lead, `adm`). Computed asynchronously by
   * `resolveDefaultEscalationAgentIds`; `undefined` = not computed (no
   * escalation, never a human), `[]` = computed, nobody eligible (recovery).
   */
  defaultEscalationAgentIds?: string[] | null;
  /** Role of the currently assigned agent, when resolved by the route. */
  assigneeAgentRole?: string | null;
  /** Replacement engineer when a persisted return assignee was terminated. */
  terminatedReturnAssigneeAgentId?: string | null;
  fallbackReturnAssigneeAgentId?: string | null;
  executionReviewParticipantAgentIds?: string[];
  executionPolicy?: IssueExecutionPolicy | Record<string, unknown> | null;
  executionState?: IssueExecutionState | Record<string, unknown> | null;
  monitorNextCheckAt?: Date | null;
  monitorWakeRequestedAt?: Date | null;
  monitorLastTriggeredAt?: Date | null;
  monitorAttemptCount?: number | null;
  monitorNotes?: string | null;
  monitorScheduledBy?: string | null;
};

type ReviewEscalationParticipant = IssueExecutionPolicy["reviewEscalationPolicy"] extends infer T
  ? T extends { participants?: infer P }
    ? NonNullable<P>[keyof NonNullable<P>] extends infer R
      ? Exclude<R, undefined | null>
      : never
    : never
  : never;

type ReviewEscalationPolicyLike = NonNullable<IssueExecutionPolicy["reviewEscalationPolicy"]>;

type ActorLike = {
  agentId?: string | null;
  userId?: string | null;
};

type RequestedAssigneePatch = {
  assigneeAgentId?: string | null;
  assigneeUserId?: string | null;
};

type TransitionInput = {
  issue: IssueLike;
  policy: IssueExecutionPolicy | null;
  previousPolicy?: IssueExecutionPolicy | null;
  requestedStatus?: string;
  requestedAssigneePatch: RequestedAssigneePatch;
  actor: ActorLike;
  allowBoardOverride?: boolean;
  commentBody?: string | null;
  reviewRequest?: IssueExecutionState["reviewRequest"] | null;
  monitorExplicitlyUpdated?: boolean;
  candidateLoads?: ReadonlyMap<string, number>;
  /**
   * myrmidon(OPE-10045): internal — the participant of a stage whose id no
   * longer exists in the policy; preferred when the replacement stage starts.
   */
  restartPreferredParticipant?: IssueExecutionStagePrincipal | null;
};

type TransitionResult = {
  patch: Record<string, unknown>;
  decision?: Pick<IssueExecutionDecision, "stageId" | "stageType" | "outcome" | "body">;
  workflowControlledAssignment?: boolean;
  /** Recovery is materialized by each route after the policy transition. */
  recoveryInteraction?: {
    idempotencyKey: string;
    queue: string;
    title: string;
    summary: string;
  };
  /**
   * Telemetry is emitted by the route after the transaction computes an
   * escalation, so all three PATCH/transition entry points share the metric.
   */
  escalationMetric?: "review_escalation_to_user_owner";
};

/**
 * Consecutive agent-initiated changes-requested rounds tolerated on one stage
 * before the pending review escalates to a configured technical reviewer or a
 * recovery queue. Policies can override `maxReviewRounds`; human decisions reset the counter.
 */
export const DEFAULT_MAX_REVIEW_ROUNDS = 3;
export const DEFAULT_ESCALATION_FALLBACK_QUEUE = "adm-review-recovery";

const COMPLETED_STATUS: IssueExecutionState["status"] = "completed";
const PENDING_STATUS: IssueExecutionState["status"] = "pending";
const CHANGES_REQUESTED_STATUS: IssueExecutionState["status"] = "changes_requested";
const MONITOR_INVALID_MESSAGE = "Monitor can only be scheduled on issues assigned to an agent in in_progress, in_review, or blocked";
const MONITOR_BOUNDS_EXHAUSTED_MESSAGE = "Monitor bounds are already exhausted";
const STAGE_DECISION_COMMENT_HINT = "Include the decision comment in the same PATCH request; prior comments are not considered.";
export const REDACTED_ISSUE_MONITOR_EXTERNAL_REF = "[redacted]";

function normalizeMonitorNotes(notes: string | null | undefined) {
  if (typeof notes !== "string") return null;
  const trimmed = notes.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const MONITOR_KIND_CI_ALIAS = "ci";
const MONITOR_CI_SERVICE_NAME = "github-ci";

/**
 * myrmidon(EMPTY-WAKES-CI-UNREADY): `monitor.kind = "ci"` is a synonym of `external_service`;
 * a caller that gave no service name gets `github-ci`. The stored kind is never `ci`.
 */
export function normalizeIssueExecutionMonitorKind(
  kind: string | null,
  serviceName: string | null,
): { kind: "external_service" | null; serviceName: string | null } {
  if (kind === MONITOR_KIND_CI_ALIAS) {
    return { kind: "external_service", serviceName: serviceName ?? MONITOR_CI_SERVICE_NAME };
  }
  return { kind: kind as "external_service" | null, serviceName };
}

function normalizeMonitorText(value: string | null | undefined) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function redactIssueMonitorExternalRef(value: string | null | undefined) {
  return normalizeMonitorText(value) ? REDACTED_ISSUE_MONITOR_EXTERNAL_REF : null;
}

function monitorMetadataFromPolicy(monitor: IssueExecutionMonitorPolicy) {
  return {
    kind: monitor.kind ?? null,
    serviceName: normalizeMonitorText(monitor.serviceName),
    externalRef: redactIssueMonitorExternalRef(monitor.externalRef),
    timeoutAt: monitor.timeoutAt ?? null,
    maxAttempts: monitor.maxAttempts ?? null,
    recoveryPolicy: monitor.recoveryPolicy ?? null,
  };
}

function monitorMetadataFromState(state: IssueExecutionMonitorState | null | undefined) {
  return {
    kind: state?.kind ?? null,
    serviceName: normalizeMonitorText(state?.serviceName),
    externalRef: redactIssueMonitorExternalRef(state?.externalRef),
    timeoutAt: state?.timeoutAt ?? null,
    maxAttempts: state?.maxAttempts ?? null,
    recoveryPolicy: state?.recoveryPolicy ?? null,
  };
}

function blankExecutionState(): IssueExecutionState {
  return {
    status: "idle",
    currentStageId: null,
    currentStageIndex: null,
    currentStageType: null,
    currentParticipant: null,
    returnAssignee: null,
    reviewRequest: null,
    completedStageIds: [],
    lastDecisionId: null,
    lastDecisionOutcome: null,
    monitor: null,
  };
}

function isoString(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  return value;
}

function monitorStatesEqual(left: IssueExecutionMonitorState | null, right: IssueExecutionMonitorState | null): boolean {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

function executionStateWithMonitor(
  stageState: IssueExecutionState | null,
  monitorState: IssueExecutionMonitorState | null,
): IssueExecutionState | null {
  if (!stageState && !monitorState) return null;
  const base = stageState ? { ...stageState } : blankExecutionState();
  return {
    ...base,
    monitor: monitorState,
  };
}

function derivePersistedMonitorState(input: {
  issue: IssueLike;
  state: IssueExecutionState | null;
  policy: IssueExecutionPolicy | null;
}): IssueExecutionMonitorState | null {
  const fromState = input.state?.monitor ?? null;
  const scheduledMonitor = input.policy?.monitor ?? null;
  const nextCheckAt = isoString(input.issue.monitorNextCheckAt) ?? scheduledMonitor?.nextCheckAt ?? fromState?.nextCheckAt ?? null;
  const lastTriggeredAt = isoString(input.issue.monitorLastTriggeredAt) ?? fromState?.lastTriggeredAt ?? null;
  const attemptCount = input.issue.monitorAttemptCount ?? fromState?.attemptCount ?? 0;
  const notes = scheduledMonitor?.notes ?? normalizeMonitorNotes(input.issue.monitorNotes) ?? fromState?.notes ?? null;
  const scheduledByRaw = input.issue.monitorScheduledBy ?? scheduledMonitor?.scheduledBy ?? fromState?.scheduledBy ?? null;
  const scheduledBy =
    scheduledByRaw === "assignee" || scheduledByRaw === "board" ? scheduledByRaw : null;
  const metadata = scheduledMonitor ? monitorMetadataFromPolicy(scheduledMonitor) : monitorMetadataFromState(fromState);

  if (nextCheckAt) {
    return {
      status: "scheduled",
      nextCheckAt,
      lastTriggeredAt,
      attemptCount,
      notes,
      scheduledBy,
      ...metadata,
      clearedAt: null,
      clearReason: null,
    };
  }

  if (fromState?.status === "cleared") {
    return {
      ...fromState,
      // myrmidon(MON-RESTORE): retain this field through persisted-state normalization.
      nextScheduledAt: fromState.nextScheduledAt ?? null,
      notes,
      scheduledBy,
      attemptCount,
      lastTriggeredAt,
      ...metadata,
    };
  }

  if (fromState?.status === "triggered" || lastTriggeredAt || attemptCount > 0) {
    return {
      status: "triggered",
      nextCheckAt: null,
      lastTriggeredAt,
      attemptCount,
      notes,
      scheduledBy,
      ...metadata,
      clearedAt: null,
      clearReason: null,
    };
  }

  return null;
}

function buildScheduledMonitorState(
  previous: IssueExecutionMonitorState | null,
  monitor: IssueExecutionMonitorPolicy,
): IssueExecutionMonitorState {
  return {
    status: "scheduled",
    nextCheckAt: monitor.nextCheckAt,
    // myrmidon(MON-RESTORE): carry attempts and schedule lineage when a monitor is restored.
    nextScheduledAt: monitor.nextCheckAt,
    lastTriggeredAt: previous?.lastTriggeredAt ?? null,
    attemptCount: previous?.attemptCount ?? 0,
    notes: monitor.notes ?? null,
    scheduledBy: monitor.scheduledBy,
    ...monitorMetadataFromPolicy(monitor),
    clearedAt: null,
    clearReason: null,
  };
}

function buildTriggeredMonitorState(input: {
  previous: IssueExecutionMonitorState | null;
  triggeredAt: Date;
}): IssueExecutionMonitorState {
  return {
    status: "triggered",
    nextCheckAt: null,
    lastTriggeredAt: input.triggeredAt.toISOString(),
    attemptCount: (input.previous?.attemptCount ?? 0) + 1,
    notes: input.previous?.notes ?? null,
    scheduledBy: input.previous?.scheduledBy ?? null,
    ...monitorMetadataFromState(input.previous),
    clearedAt: null,
    clearReason: null,
  };
}

function buildClearedMonitorState(input: {
  previous: IssueExecutionMonitorState | null;
  clearReason: IssueExecutionMonitorClearReason;
  clearedAt: Date;
}): IssueExecutionMonitorState {
  return {
    status: "cleared",
    nextCheckAt: null,
    // myrmidon(MON-RESTORE): preserve the prior scheduled time for recovery-only restore.
    nextScheduledAt:
      input.previous?.status === "scheduled"
        ? input.previous.nextCheckAt
        : input.previous?.nextScheduledAt ?? null,
    lastTriggeredAt: input.previous?.lastTriggeredAt ?? null,
    attemptCount: input.previous?.attemptCount ?? 0,
    notes: input.previous?.notes ?? null,
    scheduledBy: input.previous?.scheduledBy ?? null,
    ...monitorMetadataFromState(input.previous),
    clearedAt: input.clearedAt.toISOString(),
    clearReason: input.clearReason,
  };
}

function issueAllowsMonitor(status: string, assigneeAgentId: string | null, assigneeUserId: string | null) {
  return Boolean(assigneeAgentId) && !assigneeUserId && (status === "in_progress" || status === "in_review" || status === "blocked");
}

function monitorClearReasonForIssue(
  status: string,
  assigneeAgentId: string | null,
  assigneeUserId: string | null,
): IssueExecutionMonitorClearReason | null {
  if (status === "done") return "done";
  if (status === "cancelled") return "cancelled";
  if (status === "blocked") return null;
  if (!issueAllowsMonitor(status, assigneeAgentId, assigneeUserId)) {
    if (assigneeUserId || !assigneeAgentId) return "invalid_assignee";
    return "invalid_status";
  }
  return null;
}

function parseMonitorDate(value: string | null | undefined) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function exhaustedMonitorClearReason(input: {
  monitor: IssueExecutionMonitorPolicy;
  attemptCount: number;
  now: Date;
}): IssueExecutionMonitorClearReason | null {
  const timeoutAt = parseMonitorDate(input.monitor.timeoutAt ?? null);
  if (timeoutAt && input.now.getTime() >= timeoutAt.getTime()) {
    return "timeout_exceeded";
  }
  const maxAttempts = input.monitor.maxAttempts ?? null;
  if (maxAttempts !== null && input.attemptCount >= maxAttempts) {
    return "max_attempts_exhausted";
  }
  return null;
}

function nextAssigneeIds(input: {
  issue: IssueLike;
  requestedAssigneePatch: RequestedAssigneePatch;
  stagePatch: Record<string, unknown>;
}) {
  const assigneeAgentId =
    input.stagePatch.assigneeAgentId !== undefined
      ? (input.stagePatch.assigneeAgentId as string | null)
      : input.requestedAssigneePatch.assigneeAgentId !== undefined
        ? input.requestedAssigneePatch.assigneeAgentId ?? null
        : input.issue.assigneeAgentId ?? null;
  const assigneeUserId =
    input.stagePatch.assigneeUserId !== undefined
      ? (input.stagePatch.assigneeUserId as string | null)
      : input.requestedAssigneePatch.assigneeUserId !== undefined
        ? input.requestedAssigneePatch.assigneeUserId ?? null
        : input.issue.assigneeUserId ?? null;
  return { assigneeAgentId, assigneeUserId };
}

export function stripMonitorFromExecutionPolicy(policy: IssueExecutionPolicy | null): IssueExecutionPolicy | null {
  if (!policy) return null;
  if (!policy.monitor) return policy;
  if (policy.stages.length === 0) return null;
  return {
    ...policy,
    monitor: undefined,
  };
}

export function setIssueExecutionPolicyMonitorScheduledBy(
  policy: IssueExecutionPolicy | null,
  scheduledBy: IssueMonitorScheduledBy,
): IssueExecutionPolicy | null {
  if (!policy?.monitor) return policy;
  return {
    ...policy,
    monitor: {
      ...policy.monitor,
      scheduledBy,
    },
  };
}

export function safeNormalizeIssueExecutionPolicy(input: unknown): IssueExecutionPolicy | null {
  if (input == null) return null;
  try {
    return normalizeIssueExecutionPolicy(input);
  } catch {
    return null;
  }
}

export function normalizeIssueExecutionPolicy(input: unknown): IssueExecutionPolicy | null {
  if (input == null) return null;
  // Older persisted rows or legacy callers may contain `sequential`; normalize it to `normal`
  // so existing policies with stages and monitor are preserved without failing validation.
  const legacyCoerced =
    typeof input === "object" &&
    !Array.isArray(input) &&
    (input as { mode?: unknown }).mode === "sequential"
      ? { ...input, mode: "normal" }
      : input;
  const parsed = issueExecutionPolicySchema.safeParse(legacyCoerced);
  if (!parsed.success) {
    throw unprocessable("Invalid execution policy", parsed.error.flatten());
  }

  const stages = parsed.data.stages
    .map((stage) => {
      const participants: IssueExecutionStage["participants"] = stage.participants
        .map((participant) => ({
          id: participant.id ?? randomUUID(),
          type: participant.type,
          agentId: participant.type === "agent" ? participant.agentId ?? null : null,
          userId: participant.type === "user" ? participant.userId ?? null : null,
        }))
        .filter((participant) => (participant.type === "agent" ? Boolean(participant.agentId) : Boolean(participant.userId)));

      const dedupedParticipants: IssueExecutionStage["participants"] = [];
      const seen = new Set<string>();
      for (const participant of participants) {
        const key = participant.type === "agent" ? `agent:${participant.agentId}` : `user:${participant.userId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        dedupedParticipants.push(participant);
      }

      if (dedupedParticipants.length === 0) return null;
      return {
        id: stage.id ?? randomUUID(),
        type: stage.type,
        approvalsNeeded: 1 as const,
        participants: dedupedParticipants,
        ...(stage.requirements ? { requirements: stage.requirements } : {}),
      };
    })
    .filter((stage): stage is NonNullable<typeof stage> => stage !== null);

  const monitor = parsed.data.monitor
    ? {
      nextCheckAt: parsed.data.monitor.nextCheckAt,
      notes: normalizeMonitorNotes(parsed.data.monitor.notes),
      scheduledBy: parsed.data.monitor.scheduledBy,
      ...normalizeIssueExecutionMonitorKind(
        parsed.data.monitor.kind ?? null,
        normalizeMonitorText(parsed.data.monitor.serviceName),
      ),
      externalRef: redactIssueMonitorExternalRef(parsed.data.monitor.externalRef),
      timeoutAt: parsed.data.monitor.timeoutAt ?? null,
      maxAttempts: parsed.data.monitor.maxAttempts ?? null,
      recoveryPolicy: parsed.data.monitor.recoveryPolicy ?? null,
    }
    : null;

  const reviewPreset = parsed.data.reviewPreset;
  const authorizationPolicy = parsed.data.authorizationPolicy;

  if (stages.length === 0 && !monitor && !reviewPreset && !authorizationPolicy && !parsed.data.reviewEscalationPolicy) return null;

  return {
    mode: parsed.data.mode ?? "normal",
    commentRequired: true,
    stages,
    ...(monitor ? { monitor } : {}),
    ...(reviewPreset ? { reviewPreset } : {}),
    ...(authorizationPolicy ? { authorizationPolicy } : {}),
    ...(parsed.data.maxReviewRounds != null ? { maxReviewRounds: parsed.data.maxReviewRounds } : {}),
    ...(parsed.data.reviewEscalationPolicy ? {
      reviewEscalationPolicy: {
        ...parsed.data.reviewEscalationPolicy,
        participantRoles: ["lead", "architect", "secondary_reviewer"].filter((role) =>
          parsed.data.reviewEscalationPolicy?.participantRoles.includes(role as "lead" | "architect" | "secondary_reviewer"),
        ) as NonNullable<IssueExecutionPolicy["reviewEscalationPolicy"]>["participantRoles"],
      },
    } : {}),
  };
}

export function parseIssueExecutionState(input: unknown): IssueExecutionState | null {
  if (input == null) return null;
  const parsed = issueExecutionStateSchema.safeParse(input);
  if (!parsed.success) return null;
  return parsed.data;
}

export function pendingReviewEscalationTarget(state: IssueExecutionState | null): IssueExecutionStagePrincipal | null {
  return state?.status === PENDING_STATUS && state.currentStageType === "review" &&
    state.escalationReason === "review_round_limit" ? state.escalationToParticipant ?? null : null;
}

export function assigneePrincipal(input: AssigneeLike): IssueExecutionStagePrincipal | null {
  if (input.assigneeAgentId) {
    return { type: "agent", agentId: input.assigneeAgentId, userId: null };
  }
  if (input.assigneeUserId) {
    return { type: "user", userId: input.assigneeUserId, agentId: null };
  }
  return null;
}

function actorPrincipal(actor: ActorLike): IssueExecutionStagePrincipal | null {
  if (actor.agentId) return { type: "agent", agentId: actor.agentId, userId: null };
  if (actor.userId) return { type: "user", userId: actor.userId, agentId: null };
  return null;
}

function principalsEqual(a: IssueExecutionStagePrincipal | null, b: IssueExecutionStagePrincipal | null): boolean {
  if (!a || !b) return false;
  if (a.type !== b.type) return false;
  return a.type === "agent" ? a.agentId === b.agentId : a.userId === b.userId;
}

export function resolveMaxReviewRounds(policy: IssueExecutionPolicy | null): number {
  const configured = policy?.reviewEscalationPolicy?.maxReviewRounds ?? policy?.maxReviewRounds;
  if (configured == null) return DEFAULT_MAX_REVIEW_ROUNDS;
  return typeof configured === "number" && configured > 0 ? configured : DEFAULT_MAX_REVIEW_ROUNDS;
}

export function resolveReviewEscalationParticipant(
  issue: IssueLike,
  policy: IssueExecutionPolicy | null,
  current?: IssueExecutionStagePrincipal | null,
  /** Already-escalated holder whose role the progression continues after. */
  escalatedHolder?: IssueExecutionStagePrincipal | null,
): IssueExecutionStagePrincipal | null {
  const configured = policy?.reviewEscalationPolicy ?? issue.reviewEscalationPolicy;
  const reviewOwnerIds = new Set([issue.responsibleUserId, issue.createdByUserId].filter((id): id is string => Boolean(id)));
  if (
    configured &&
    typeof configured.policyRevision === "string" &&
    configured.policyRevision.trim().length > 0 &&
    Array.isArray(configured.participantRoles) &&
    configured.participantRoles.length > 0
  ) {
    const lookup = (role: (typeof configured.participantRoles)[number]) =>
      issue.reviewEscalationParticipants?.[role] ?? configured.participants?.[role];
    // Progression lead -> architect -> secondary: when the actor that just
    // exhausted its rounds is itself an escalated reviewer, continue after its
    // role; in every case never hand the stage back to the same actor.
    const currentRoleIndex = escalatedHolder?.type === "agent" && escalatedHolder.agentId
      ? configured.participantRoles.findIndex((role) => lookup(role)?.agentId === escalatedHolder.agentId)
      : -1;
    for (const role of configured.participantRoles.slice(currentRoleIndex + 1)) {
      const participant = lookup(role);
      if (!participant || participant.type !== "agent" || !participant.agentId) continue;
      if (participant.projectId && participant.projectId !== issue.projectId) continue;
      if (participant.casteKey && participant.casteKey !== issue.casteKey) continue;
      if (reviewOwnerIds.has(participant.agentId)) continue;
      if (current?.type === "agent" && current.agentId === participant.agentId) continue;
      return { type: "agent", agentId: participant.agentId, userId: null };
    }
  }
  // Configured policies are strict: they never fall back to the issue owner or
  // another stage participant.
  if (configured && Array.isArray(configured.participantRoles) && configured.participantRoles.length > 0) return null;
  // myrmidon(OPE-9031): without a policy the stage goes to the next agent of
  // the senior chain, never to a human.
  const chain =
    issue.defaultEscalationAgentIds ??
    (Array.isArray((configured as any)?.escalationAgentIds) ? (configured as any).escalationAgentIds : null);
  if (!chain) return null;
  const holderIndex = escalatedHolder?.type === "agent" && escalatedHolder.agentId
    ? chain.indexOf(escalatedHolder.agentId)
    : -1;
  for (const agentId of chain.slice(holderIndex + 1)) {
    if (current?.type === "agent" && current.agentId === agentId) continue;
    return { type: "agent", agentId, userId: null };
  }
  return null;
}

/**
 * myrmidon(OPE-9031): true when this issue may hit the review round limit with
 * no configured escalation policy, i.e. the callers must compute
 * `defaultEscalationAgentIds` before the transition. Cheap and pure so the
 * callers only query the agent tree when it matters.
 */
export function mayNeedDefaultEscalationChain(
  issue: IssueLike,
  policy: IssueExecutionPolicy | null,
): boolean {
  if (!policy || policy.reviewEscalationPolicy || issue.reviewEscalationPolicy) return false;
  const state = parseIssueExecutionState(issue.executionState);
  if (!state || state.status !== PENDING_STATUS) return false;
  return (state.changesRequestedCount ?? 0) + 1 >= resolveMaxReviewRounds(policy);
}

function findStageById(policy: IssueExecutionPolicy, stageId: string | null | undefined) {
  if (!stageId) return null;
  return policy.stages.find((stage) => stage.id === stageId) ?? null;
}

function nextPendingStage(policy: IssueExecutionPolicy, state: IssueExecutionState | null) {
  const completed = new Set(state?.completedStageIds ?? []);
  return policy.stages.find((stage) => !completed.has(stage.id)) ?? null;
}

function nextPendingStageAfter(
  policy: IssueExecutionPolicy,
  completedStage: IssueExecutionStage,
  state: IssueExecutionState | null,
) {
  const completed = new Set(state?.completedStageIds ?? []);
  const completedIndex = policy.stages.findIndex((stage) => stage.id === completedStage.id);
  return policy.stages.find((stage, index) => index > completedIndex && !completed.has(stage.id)) ?? null;
}

function selectStageParticipant(
  stage: IssueExecutionStage,
  opts?: {
    preferred?: IssueExecutionStagePrincipal | null;
    exclude?: IssueExecutionStagePrincipal | (IssueExecutionStagePrincipal | null)[] | null;
    candidateLoads?: ReadonlyMap<string, number>;
  },
): IssueExecutionStagePrincipal | null {
  const rawExclude = opts?.exclude ?? null;
  const rawExcluded = Array.isArray(rawExclude) ? rawExclude : rawExclude ? [rawExclude] : [];
  const excluded = rawExcluded.filter(
    (candidate): candidate is IssueExecutionStagePrincipal => candidate != null,
  );
  const participants = stage.participants.filter(
    (participant) => !excluded.some((candidate) => principalsEqual(participant, candidate)),
  );
  if (participants.length === 0) return null;
  if (opts?.preferred) {
    const preferred = participants.find((participant) => principalsEqual(participant, opts.preferred ?? null));
    if (preferred) return preferred;
  }
  if (opts?.candidateLoads && participants.length > 1) {
    const sorted = [...participants].sort((a, b) => {
      const loadA = a.type === "agent" && a.agentId ? (opts.candidateLoads?.get(a.agentId) ?? 0) : 0;
      const loadB = b.type === "agent" && b.agentId ? (opts.candidateLoads?.get(b.agentId) ?? 0) : 0;
      if (loadA !== loadB) return loadA - loadB;
      const idA = (a.type === "agent" ? a.agentId : a.userId) ?? "";
      const idB = (b.type === "agent" ? b.agentId : b.userId) ?? "";
      return idA.localeCompare(idB);
    });
    const best = sorted[0];
    return best ? { type: best.type, agentId: best.agentId ?? null, userId: best.userId ?? null } : null;
  }
  const first = participants[0];
  return first ? { type: first.type, agentId: first.agentId ?? null, userId: first.userId ?? null } : null;
}

function stageHasParticipant(stage: IssueExecutionStage, participant: IssueExecutionStagePrincipal | null): boolean {
  if (!participant) return false;
  return stage.participants.some((candidate) => principalsEqual(candidate, participant));
}

function patchForPrincipal(principal: IssueExecutionStagePrincipal | null) {
  if (!principal) {
    return { assigneeAgentId: null, assigneeUserId: null };
  }
  return principal.type === "agent"
    ? { assigneeAgentId: principal.agentId ?? null, assigneeUserId: null }
    : { assigneeAgentId: null, assigneeUserId: principal.userId ?? null };
}

function buildCompletedState(previous: IssueExecutionState | null, currentStage: IssueExecutionStage): IssueExecutionState {
  const completedStageIds = Array.from(new Set([...(previous?.completedStageIds ?? []), currentStage.id]));
  return {
    status: COMPLETED_STATUS,
    currentStageId: null,
    currentStageIndex: null,
    currentStageType: null,
    currentParticipant: null,
    returnAssignee: previous?.returnAssignee ?? null,
    reviewRequest: null,
    completedStageIds,
    lastDecisionId: previous?.lastDecisionId ?? null,
    lastDecisionOutcome: "approved",
    monitor: previous?.monitor ?? null,
    changesRequestedCount: 0,
  };
}

function buildStateWithCompletedStages(input: {
  previous: IssueExecutionState | null;
  completedStageIds: string[];
  returnAssignee: IssueExecutionStagePrincipal | null;
}): IssueExecutionState {
  return {
    status: input.previous?.status ?? PENDING_STATUS,
    currentStageId: input.previous?.currentStageId ?? null,
    currentStageIndex: input.previous?.currentStageIndex ?? null,
    currentStageType: input.previous?.currentStageType ?? null,
    currentParticipant: input.previous?.currentParticipant ?? null,
    returnAssignee: input.previous?.returnAssignee ?? input.returnAssignee,
    reviewRequest: input.previous?.reviewRequest ?? null,
    completedStageIds: input.completedStageIds,
    lastDecisionId: input.previous?.lastDecisionId ?? null,
    lastDecisionOutcome: input.previous?.lastDecisionOutcome ?? null,
    monitor: input.previous?.monitor ?? null,
    // myrmidon(OPE-11970): the state keeps its status, so it keeps the head of the last return.
    ...(input.previous?.lastChangesRequestedHeadSha
      ? { lastChangesRequestedHeadSha: input.previous.lastChangesRequestedHeadSha }
      : {}),
    // myrmidon(1.7-GOAL-JUDGE, OPE-12149): the judge round budget must survive
    // stage-completion bookkeeping, otherwise every new cycle restarts at round 1.
    ...(input.previous?.goalJudgeRound !== undefined
      ? { goalJudgeRound: input.previous.goalJudgeRound }
      : {}),
  };
}

function buildSkippedStageCompletedState(input: {
  previous: IssueExecutionState | null;
  completedStageIds: string[];
  returnAssignee: IssueExecutionStagePrincipal | null;
}): IssueExecutionState {
  return {
    status: COMPLETED_STATUS,
    currentStageId: null,
    currentStageIndex: null,
    currentStageType: null,
    currentParticipant: null,
    returnAssignee: input.previous?.returnAssignee ?? input.returnAssignee,
    reviewRequest: null,
    completedStageIds: input.completedStageIds,
    lastDecisionId: input.previous?.lastDecisionId ?? null,
    lastDecisionOutcome: input.previous?.lastDecisionOutcome ?? null,
    monitor: input.previous?.monitor ?? null,
  };
}

function buildPendingState(input: {
  previous: IssueExecutionState | null;
  stage: IssueExecutionStage;
  stageIndex: number;
  participant: IssueExecutionStagePrincipal;
  returnAssignee: IssueExecutionStagePrincipal | null;
  reviewRequest?: IssueExecutionState["reviewRequest"] | null;
  changesRequestedCount?: number;
  reviewCycleId?: string | null;
  escalationPolicyRevision?: string | null;
  escalationReason?: IssueExecutionState["escalationReason"];
  escalationFromParticipant?: IssueExecutionStagePrincipal | null;
  escalationToParticipant?: IssueExecutionStagePrincipal | null;
}): IssueExecutionState {
  return {
    status: PENDING_STATUS,
    currentStageId: input.stage.id,
    currentStageIndex: input.stageIndex,
    currentStageType: input.stage.type,
    currentParticipant: input.participant,
    returnAssignee: input.returnAssignee,
    reviewRequest: input.reviewRequest ?? null,
    completedStageIds: input.previous?.completedStageIds ?? [],
    lastDecisionId: input.previous?.lastDecisionId ?? null,
    lastDecisionOutcome: input.previous?.lastDecisionOutcome ?? null,
    monitor: input.previous?.monitor ?? null,
    changesRequestedCount: input.changesRequestedCount ?? input.previous?.changesRequestedCount ?? 0,
    // myrmidon(OPE-11970): the executor resubmits, the reviewer decides again: the next
    // return compares its PR head with the head of the previous return.
    ...(input.previous?.lastChangesRequestedHeadSha
      ? { lastChangesRequestedHeadSha: input.previous.lastChangesRequestedHeadSha }
      : {}),
    // myrmidon(1.7-GOAL-JUDGE, OPE-12149): the judge round budget must survive a
    // re-entry into the review stage, otherwise every cycle restarts at round 1.
    ...(input.previous?.goalJudgeRound !== undefined
      ? { goalJudgeRound: input.previous.goalJudgeRound }
      : {}),
    ...(input.reviewCycleId ? { reviewCycleId: input.reviewCycleId } : {}),
    ...(input.escalationPolicyRevision || input.previous?.escalationPolicyRevision
      ? { escalationPolicyRevision: input.escalationPolicyRevision ?? input.previous?.escalationPolicyRevision }
      : {}),
    ...(input.escalationReason !== undefined
      ? { escalationReason: input.escalationReason }
      : input.previous?.escalationReason !== undefined
        ? { escalationReason: input.previous.escalationReason }
        : {}),
    ...(input.escalationFromParticipant !== undefined
      ? { escalationFromParticipant: input.escalationFromParticipant }
      : input.previous?.escalationFromParticipant !== undefined
        ? { escalationFromParticipant: input.previous.escalationFromParticipant }
        : {}),
    ...(input.escalationToParticipant !== undefined
      ? { escalationToParticipant: input.escalationToParticipant }
      : input.previous?.escalationToParticipant !== undefined
        ? { escalationToParticipant: input.previous.escalationToParticipant }
        : {}),
  };
}

function buildChangesRequestedState(
  previous: IssueExecutionState,
  currentStage: IssueExecutionStage,
  changesRequestedCount: number,
): IssueExecutionState {
  return {
    ...previous,
    status: CHANGES_REQUESTED_STATUS,
    currentStageId: currentStage.id,
    currentStageType: currentStage.type,
    reviewRequest: null,
    lastDecisionOutcome: "changes_requested",
    changesRequestedCount,
  };
}

function buildPendingStagePatch(input: {
  patch: Record<string, unknown>;
  previous: IssueExecutionState | null;
  policy: IssueExecutionPolicy;
  stage: IssueExecutionStage;
  participant: IssueExecutionStagePrincipal;
  returnAssignee: IssueExecutionStagePrincipal | null;
  reviewRequest?: IssueExecutionState["reviewRequest"] | null;
  reviewCycleId?: string | null;
  escalationPolicyRevision?: string | null;
  escalationReason?: IssueExecutionState["escalationReason"];
  escalationFromParticipant?: IssueExecutionStagePrincipal | null;
  escalationToParticipant?: IssueExecutionStagePrincipal | null;
  changesRequestedCount?: number;
}) {
  input.patch.status = "in_review";
  Object.assign(input.patch, patchForPrincipal(input.participant));
  input.patch.executionState = buildPendingState({
    previous: input.previous,
    stage: input.stage,
    stageIndex: input.policy.stages.findIndex((candidate) => candidate.id === input.stage.id),
    participant: input.participant,
    returnAssignee: input.returnAssignee,
    reviewRequest: input.reviewRequest,
    reviewCycleId: input.reviewCycleId,
    escalationPolicyRevision: input.escalationPolicyRevision,
    escalationReason: input.escalationReason,
    escalationFromParticipant: input.escalationFromParticipant,
    escalationToParticipant: input.escalationToParticipant,
    changesRequestedCount: input.changesRequestedCount,
  });
}

function safeReturnAssignee(
  currentAssignee: IssueExecutionStagePrincipal | null,
  reviewStage: IssueExecutionStage | null,
  issue: IssueLike,
  actor: IssueExecutionStagePrincipal | null,
) {
  const reviewerIds = issue.executionReviewParticipantAgentIds ?? [];
  const isReviewerRole = (role: string | null | undefined) => role === "reviewer" || role === "lead";
  const isReviewer = (principal: IssueExecutionStagePrincipal | null) => {
    if (principal?.type !== "agent") return false;
    const isCurrentAssignee = principal.agentId === issue.assigneeAgentId;
    const assignedAgentIsReviewer = isCurrentAssignee && isReviewerRole(issue.assigneeAgentRole);
    return assignedAgentIsReviewer ||
      reviewerIds.includes(principal.agentId ?? "") ||
      (!isCurrentAssignee && (reviewStage ? stageHasParticipant(reviewStage, principal) : false));
  };
  if (!isReviewer(currentAssignee)) return currentAssignee;
  if (currentAssignee?.type === "agent" &&
      currentAssignee.agentId === issue.assigneeAgentId && isReviewerRole(issue.assigneeAgentRole)) return null;
  if (!isReviewer(actor)) return actor;
  return null;
}

function replaceTerminatedReturnAssignee(
  currentAssignee: IssueExecutionStagePrincipal | null,
  issue: IssueLike,
) {
  if (
    currentAssignee?.type !== "agent" ||
    currentAssignee.agentId !== issue.terminatedReturnAssigneeAgentId ||
    !issue.fallbackReturnAssigneeAgentId
  ) {
    return currentAssignee;
  }
  return { type: "agent" as const, agentId: issue.fallbackReturnAssigneeAgentId };
}

function clearExecutionStatePatch(input: {
  patch: Record<string, unknown>;
  issueStatus: string;
  requestedStatus?: string;
  requestedAssigneePatchProvided?: boolean;
  returnAssignee: IssueExecutionStagePrincipal | null;
}) {
  input.patch.executionState = null;
  if (input.issueStatus === "in_review") {
    if (input.requestedStatus === undefined) input.patch.status = "in_progress";
    if (!input.requestedAssigneePatchProvided && input.returnAssignee) {
      Object.assign(input.patch, patchForPrincipal(input.returnAssignee));
    }
  }
}

function canAutoSkipPendingStage(input: {
  stage: IssueExecutionStage;
  returnAssignee: IssueExecutionStagePrincipal | null;
  requestedStatus?: string;
  /** OPE-12995: only true when the stage itself declares requirements.skip. */
  skipVerify?: boolean;
}) {
  if (input.requestedStatus !== "done" || !input.returnAssignee) {
    return false;
  }
  // OPE-12995: a verify stage must never be skipped silently — its whole
  // point is an independent record after deploy — unless the stage itself
  // was configured with requirements.skip (docs/settings tasks).
  if (input.stage.type === "verify" && !input.skipVerify) {
    return false;
  }
  if (input.stage.type !== "review" && input.stage.type !== "verify") {
    return false;
  }
  return input.stage.participants.length > 0 &&
    input.stage.participants.every((participant) => principalsEqual(participant, input.returnAssignee));
}

/**
 * OPE-12995 (VERIFY-ON-PROD): deploy version / check method evidence carried
 * by a verify-approve decision comment (`deploy version: …`, `check method: …`).
 */
export function verifyEvidenceFromComment(comment: string): {
  deployVersion: string | null;
  checkMethod: string | null;
} {
  const deployVersion = /^\s*(?:deploy[_ -]?version|version)\s*[:=]\s*(.+)$/im.exec(comment)?.[1]?.trim() ?? null;
  const checkMethod = /^\s*(?:check[_ -]?method|method)\s*[:=]\s*(.+)$/im.exec(comment)?.[1]?.trim() ?? null;
  return {
    deployVersion: deployVersion || null,
    checkMethod: checkMethod || null,
  };
}

function assertVerifyEvidence(input: {
  stage: IssueExecutionStage;
  commentBody: string;
  isRelease?: boolean;
}) {
  if (input.stage.requirements?.skip) return;
  const isRelease = input.isRelease ?? false;
  const requirements = {
    deployVersion: isRelease || (input.stage.requirements?.deployVersion ?? false),
    checkMethod: isRelease || (input.stage.requirements?.checkMethod ?? false),
  };
  if (!requirements.deployVersion && !requirements.checkMethod) return;
  const evidence = verifyEvidenceFromComment(input.commentBody);
  const missing: string[] = [];
  if (requirements.deployVersion && !evidence.deployVersion) missing.push("deploy version");
  if (requirements.checkMethod && !evidence.checkMethod) missing.push("check method");
  if (missing.length > 0) {
    throw unprocessable(
      `Approving a verify stage requires the ${missing.join(" and ")} in the decision comment (for example "deploy version: 2026.11.12" / "check method: manual smoke on the board"). ${STAGE_DECISION_COMMENT_HINT}`,
    );
  }
}

/**
 * myrmidon(OPE-12231): REVIEW-INDEPENDENCE. Everyone who is doing (or just
 * finished) the work — the issue assignee, the submitting actor and the
 * persisted return assignee — is excluded from reviewer selection for the
 * next stage, on top of whatever single-principal exclusion the caller
 * already passes (historically the return assignee).
 *
 * During review the issue assignee is the reviewer, not the executor, so it
 * stays eligible (and keeps its sticky escalated hold). The same holds for
 * a blocked-review restart, where the previous reviewer must be preserved
 * verbatim (review-stage-restart semantics, OPE-10045). In every other
 * status the assignee — and, unless the board is driving, the submitting
 * actor — are the executors of the submitted work.
 */
function executorPrincipals(input: {
  issue: IssueLike;
  existingState: IssueExecutionState | null;
  actor: IssueExecutionStagePrincipal | null;
  allowBoardOverride?: boolean;
}): IssueExecutionStagePrincipal[] {
  const principals: IssueExecutionStagePrincipal[] = [];
  const add = (principal: IssueExecutionStagePrincipal | null) => {
    if (principal && !principals.some((candidate) => principalsEqual(candidate, principal))) {
      principals.push(principal);
    }
  };
  add(input.existingState?.returnAssignee ?? null);
  if (input.issue.status !== "in_review" && input.issue.status !== "blocked") {
    // A reviewer/lead-role assignee is not an executor merely because the issue
    // still points at them; the submitting actor is the executor here. The same
    // holds when the assignee sits in the review roster itself: the route
    // exposes the roster as executionReviewParticipantAgentIds and
    // safeReturnAssignee already treats roster membership as reviewer status
    // (OPE-9487). The executor exclusion must use the same reviewer definition,
    // otherwise a single-roster-member review stage empties out and a legal
    // submission dies with "No eligible review participant" (OPE-12231).
    const assigneeInReviewRoster =
      input.issue.assigneeAgentId != null &&
      (input.issue.executionReviewParticipantAgentIds ?? []).includes(input.issue.assigneeAgentId);
    const assigneeIsReviewerRole =
      input.issue.assigneeAgentRole === "reviewer" ||
      input.issue.assigneeAgentRole === "lead" ||
      assigneeInReviewRoster;
    if (!assigneeIsReviewerRole) add(assigneePrincipal(input.issue));
    if (!input.allowBoardOverride) add(input.actor);
  }
  return principals;
}

/**
 * myrmidon(REVIEW-APPROVAL-RECORDED): a pending review stage whose definition
 * is missing from the policy (the policy lost its stages, or the whole policy
 * is gone, e.g. a monitor was armed on a stale copy of it) still has a
 * participant who owes a decision. Their approval (`done` with a comment) is
 * recorded against the stored stage instead of clearing the state and leaving
 * `done` to the PR gate (HTTP 409, OPE-13059/OPE-13061).
 */
function approveOrphanedPendingReviewStage(
  input: TransitionInput,
  existingState: IssueExecutionState,
  actor: IssueExecutionStagePrincipal | null,
): TransitionResult | null {
  if (
    input.requestedStatus !== "done" ||
    existingState.status !== PENDING_STATUS ||
    existingState.currentStageType !== "review" ||
    !existingState.currentStageId ||
    !existingState.currentParticipant ||
    !principalsEqual(existingState.currentParticipant, actor)
  ) {
    return null;
  }
  if (!input.commentBody?.trim()) {
    throw unprocessable(`Approving a review or approval stage requires a comment. ${STAGE_DECISION_COMMENT_HINT}`);
  }
  return {
    patch: {
      executionState: buildCompletedState(existingState, {
        id: existingState.currentStageId,
        type: "review",
        approvalsNeeded: 1,
        participants: [
          {
            id: existingState.currentParticipant.agentId ?? existingState.currentParticipant.userId ?? existingState.currentStageId,
            ...existingState.currentParticipant,
          },
        ],
      } as IssueExecutionStage),
    },
    decision: {
      stageId: existingState.currentStageId,
      stageType: "review",
      outcome: "approved",
      body: input.commentBody.trim(),
    },
  };
}

/**
 * myrmidon(REVIEW-CHANGES-LOST-STAGE): a pending review stage whose definition
 * is missing from the policy still has a participant who owes a decision. Their
 * changes requested decision (`in_progress` with a comment) is recorded against
 * the stored stage, advances the rounds counter, and returns the issue to the
 * return assignee instead of clearing execution state and rejecting with 409/422.
 */
function requestChangesOrphanedPendingReviewStage(
  input: TransitionInput,
  existingState: IssueExecutionState,
  actor: IssueExecutionStagePrincipal | null,
): TransitionResult | null {
  if (
    input.requestedStatus !== "in_progress" ||
    input.commentBody === undefined ||
    existingState.status !== PENDING_STATUS ||
    existingState.currentStageType !== "review" ||
    !existingState.currentStageId ||
    !existingState.currentParticipant ||
    !principalsEqual(existingState.currentParticipant, actor)
  ) {
    return null;
  }
  if (!input.commentBody?.trim()) {
    throw unprocessable(`Requesting changes requires a comment. ${STAGE_DECISION_COMMENT_HINT}`);
  }
  if (!existingState.returnAssignee) {
    throw unprocessable("This execution stage has no return assignee");
  }

  const activeStage: IssueExecutionStage = {
    id: existingState.currentStageId,
    type: "review",
    approvalsNeeded: 1,
    participants: [
      {
        id: existingState.currentParticipant.agentId ?? existingState.currentParticipant.userId ?? existingState.currentStageId,
        ...existingState.currentParticipant,
      },
    ],
  };

  const decision = {
    stageId: activeStage.id,
    stageType: activeStage.type,
    outcome: "changes_requested" as const,
    body: input.commentBody.trim(),
  };

  const actorIsHuman = actor?.type === "user";
  const nextRounds = actorIsHuman ? 0 : (existingState.changesRequestedCount ?? 0) + 1;

  const patch: Record<string, unknown> = {
    status: "in_progress",
  };

  const requestedAssigneePatchProvided =
    input.requestedAssigneePatch.assigneeAgentId !== undefined || input.requestedAssigneePatch.assigneeUserId !== undefined;
  const explicitAssignee = assigneePrincipal(input.requestedAssigneePatch);

  if (requestedAssigneePatchProvided) {
    Object.assign(patch, patchForPrincipal(explicitAssignee));
  } else {
    const safeAssignee = replaceTerminatedReturnAssignee(
      safeReturnAssignee(
        existingState.returnAssignee,
        activeStage,
        input.issue,
        actor,
      ),
      input.issue,
    );
    if (safeAssignee) Object.assign(patch, patchForPrincipal(safeAssignee));
  }

  patch.executionState = buildChangesRequestedState(existingState, activeStage, nextRounds);
  const replacedReturnAssignee = replaceTerminatedReturnAssignee(existingState.returnAssignee, input.issue);
  if (replacedReturnAssignee !== existingState.returnAssignee) {
    const changesRequestedState = buildChangesRequestedState(existingState, activeStage, nextRounds);
    patch.executionState = {
      ...changesRequestedState,
      returnAssignee: replacedReturnAssignee,
    };
  }

  return {
    patch,
    decision,
    workflowControlledAssignment: true,
  };
}

function applyIssueExecutionStageTransition(input: TransitionInput): TransitionResult {
  const patch: Record<string, unknown> = {};
  const isRelease = isReleaseTask(input.issue.title ?? null) ||
    (input.issue.labels ?? []).some((label) =>
      normaliseReleasePrefix(typeof label === "string" ? label : label.name) !== null,
    );
  const assertReleaseEvidence = () => {
    if (isRelease && input.issue.workProducts?.some((product) =>
      product.type === "pull_request" && product.status === "merged",
    ) && input.issue.hasCurrentReleaseEvidence !== true) {
      throw unprocessable("Cannot mark release task done without current signed deployment evidence.");
    }
  };
  const storedState = parseIssueExecutionState(input.issue.executionState);
  const escalationTarget = pendingReviewEscalationTarget(storedState);
  // Legacy writes could leave the outgoing reviewer and their round count in the stage.
  const existingState = storedState && escalationTarget && !principalsEqual(storedState.currentParticipant, escalationTarget)
    ? { ...storedState, currentParticipant: escalationTarget, changesRequestedCount: 0 }
    : storedState;
  const currentAssignee = assigneePrincipal(input.issue);
  const actor = actorPrincipal(input.actor);
  const excludedExecutors = executorPrincipals({
    issue: input.issue,
    existingState,
    actor,
    allowBoardOverride: input.allowBoardOverride,
  });
  const requestedAssigneePatchProvided =
    input.requestedAssigneePatch.assigneeAgentId !== undefined || input.requestedAssigneePatch.assigneeUserId !== undefined;
  const explicitAssignee = assigneePrincipal(input.requestedAssigneePatch);
  const currentStage = input.policy ? findStageById(input.policy, existingState?.currentStageId) : null;
  const requestedStatus = input.requestedStatus;
  const activeStage = currentStage && existingState?.status === PENDING_STATUS ? currentStage : null;
  if (escalationTarget && input.issue.status === "in_review" && requestedStatus === "in_progress") {
    if (!principalsEqual(escalationTarget, actor)) {
      throw unprocessable("Only the escalated reviewer can advance the current execution stage");
    }
    if (requestedAssigneePatchProvided) {
      throw unprocessable("An escalated review returns to the saved assignee; omit the assignee fields");
    }
  }
  const effectiveReviewRequest = input.reviewRequest === undefined
    ? existingState?.reviewRequest ?? null
    : input.reviewRequest;

  if (!input.policy) {
    if (requestedStatus === "done" && isRelease) {
      throw unprocessable("Cannot mark release task done without a verify execution stage.");
    }
    if (existingState) {
      const orphanApproval = approveOrphanedPendingReviewStage(input, existingState, actor);
      if (orphanApproval) return orphanApproval;
      if (!requestedAssigneePatchProvided) {
        const orphanChanges = requestChangesOrphanedPendingReviewStage(input, existingState, actor);
        if (orphanChanges) return orphanChanges;
      }
      patch.executionState = null;
      if (input.issue.status === "in_review") {
        patch.status = requestedStatus ?? "in_progress";
        if (requestedAssigneePatchProvided) {
          Object.assign(patch, patchForPrincipal(explicitAssignee));
        } else if (existingState.returnAssignee) {
          const safeAssignee = safeReturnAssignee(
            existingState.returnAssignee,
            null,
            input.issue,
            actor,
          );
          if (safeAssignee || !principalsEqual(actor, currentAssignee)) {
            Object.assign(patch, patchForPrincipal(safeAssignee));
          }
        } else if (requestedStatus !== undefined && actor) {
          const safeAssignee = safeReturnAssignee(currentAssignee, null, input.issue, actor);
          if (safeAssignee) Object.assign(patch, patchForPrincipal(safeAssignee));
        }
      }
    }
    return { patch };
  }

  if (
    (input.issue.status === "done" || input.issue.status === "cancelled") &&
    requestedStatus &&
    requestedStatus !== "done" &&
    requestedStatus !== "cancelled"
  ) {
    patch.executionState = null;
    return { patch };
  }

  if (existingState?.currentStageId && !currentStage) {
    // myrmidon(OPE-10045): the stored stage id is gone from the policy (the
    // policy was re-sent, e.g. by an operator returning a blocked task to
    // review). A request for `in_review` must start the policy's stage, not
    // leave the task in review with an idle state and no participant who could
    // decide. The return assignee and the previous participant carry over.
    if (requestedStatus === "in_review") {
      return applyIssueExecutionStageTransition({
        ...input,
        issue: {
          ...input.issue,
          executionState: {
            ...blankExecutionState(),
            returnAssignee: existingState.returnAssignee ?? null,
            monitor: existingState.monitor ?? null,
          },
        },
        restartPreferredParticipant: existingState.currentParticipant ?? null,
      });
    }
    if (requestedStatus === "done" && isRelease) {
      throw unprocessable("Cannot mark release task done without a verify execution stage.");
    }
    const orphanApproval = approveOrphanedPendingReviewStage(input, existingState, actor);
    if (orphanApproval) return orphanApproval;
    if (!requestedAssigneePatchProvided) {
      const orphanChanges = requestChangesOrphanedPendingReviewStage(input, existingState, actor);
      if (orphanChanges) return orphanChanges;
    }
    clearExecutionStatePatch({
      patch,
      issueStatus: input.issue.status,
      requestedStatus,
      requestedAssigneePatchProvided,
      returnAssignee: existingState.returnAssignee,
    });
    return { patch };
  }

  if (activeStage) {
    const currentParticipant =
      existingState?.currentParticipant ??
      selectStageParticipant(activeStage, {
        exclude: [
          existingState?.returnAssignee ?? null,
          ...excludedExecutors,
        ],
      });
    if (!currentParticipant) {
      throw unprocessable(`No eligible ${activeStage.type} participant is configured for this issue`);
    }

    // An escalated reviewer outside the stage roster must remain assigned for
    // both human and agent principals until that reviewer makes the decision.
    const hasEscalationMetadata = Boolean(
      existingState?.reviewCycleId || existingState?.escalationPolicyRevision,
    );
    const escalatedAgentHold =
      currentParticipant.type === "agent" &&
      !stageHasParticipant(activeStage, currentParticipant) &&
      hasEscalationMetadata &&
      // A fresh technical reviewer starts with a zero round budget, so the
      // hold is also sticky while the stage is assigned to the escalation target.
      ((existingState?.changesRequestedCount ?? 0) >= resolveMaxReviewRounds(input.policy) ||
        principalsEqual(existingState?.escalationToParticipant ?? null, currentParticipant));
    const escalatedHumanHold =
      currentParticipant.type === "user" &&
      !stageHasParticipant(activeStage, currentParticipant) &&
      (existingState?.changesRequestedCount ?? 0) >= resolveMaxReviewRounds(input.policy);
    const escalatedHold = escalationTarget !== null || escalatedAgentHold || escalatedHumanHold;
    if (escalatedHold && !principalsEqual(currentParticipant, actor)) {
      // An empty patch would not override the caller's own requested fields,
      // so a status or assignee change from a non-escalated actor must be
      // rejected outright — mirroring the "only the active participant can
      // advance" rule below — and a drifted assignee must be re-asserted
      // rather than left pointing away from the escalated human.
      const attemptedAdvanceDuringHold =
        (requestedStatus !== undefined && requestedStatus !== "in_review") ||
        (requestedAssigneePatchProvided && !principalsEqual(explicitAssignee, currentParticipant));
      if (attemptedAdvanceDuringHold) {
        throw unprocessable("Only the escalated reviewer can advance the current execution stage");
      }
      const holdDrifted =
        input.issue.status !== "in_review" ||
        !principalsEqual(currentAssignee, currentParticipant) ||
        !principalsEqual(storedState?.currentParticipant ?? null, currentParticipant);
      if (holdDrifted) {
        patch.status = "in_review";
        Object.assign(patch, patchForPrincipal(currentParticipant));
        patch.executionState = buildPendingState({
          previous: existingState,
          stage: activeStage,
          stageIndex: input.policy.stages.findIndex((candidate) => candidate.id === activeStage.id),
          participant: currentParticipant,
          returnAssignee: existingState?.returnAssignee ?? null,
          reviewRequest: effectiveReviewRequest,
          reviewCycleId: existingState?.reviewCycleId ?? null,
          escalationPolicyRevision: existingState?.escalationPolicyRevision ?? null,
          escalationReason: existingState?.escalationReason,
          escalationFromParticipant: existingState?.escalationFromParticipant,
          escalationToParticipant: existingState?.escalationToParticipant,
        });
      }
      return { patch };
    }
    if (!escalatedHold &&
        !stageHasParticipant(activeStage, currentParticipant) &&
        !principalsEqual(currentParticipant, actor)) {
      const participant = selectStageParticipant(activeStage, {
        preferred: explicitAssignee ?? existingState?.currentParticipant ?? null,
        exclude: [
          existingState?.returnAssignee ?? null,
          ...excludedExecutors,
        ],
      });
      if (!participant) {
        clearExecutionStatePatch({
          patch,
          issueStatus: input.issue.status,
          requestedStatus,
          requestedAssigneePatchProvided,
          returnAssignee: existingState?.returnAssignee ?? null,
        });
        return { patch };
      }

      buildPendingStagePatch({
        patch,
        previous: existingState,
        policy: input.policy,
        stage: activeStage,
        participant,
        returnAssignee: safeReturnAssignee(existingState?.returnAssignee ?? currentAssignee, activeStage, input.issue, actor),
        reviewRequest: effectiveReviewRequest,
      });
      return {
        patch,
        workflowControlledAssignment: true,
      };
    }

    if (principalsEqual(currentParticipant, actor)) {
      if (requestedStatus === "done") {
        if (!input.commentBody?.trim()) {
          throw unprocessable(`Approving a review or approval stage requires a comment; verify stages require one too. ${STAGE_DECISION_COMMENT_HINT}`);
        }
        // OPE-12995 (VERIFY-ON-PROD): a verify-approve decision must record
        // the deploy version and the check method the verification ran with.
        if (activeStage.type === "verify") {
          assertVerifyEvidence({
            stage: activeStage,
            commentBody: input.commentBody.trim(),
            isRelease,
          });
        }
        const approvedState = buildCompletedState(existingState, activeStage);
        // Only stages after the stage being approved are advance candidates.
        // Scanning the whole policy could wrap back to the first stage when
        // earlier completedStageIds no longer match the policy (e.g. stage ids
        // were regenerated by a mid-flow policy edit), turning a final-stage
        // approval into an endless re-review loop (#7893).
        const nextStage = nextPendingStageAfter(input.policy, activeStage, approvedState);

        if (!nextStage) {
          if (
            isRelease &&
            !input.policy.stages.some((stage) =>
              stage.type === "verify" &&
              (stage.requirements?.skip === true || approvedState.completedStageIds.includes(stage.id)),
            )
          ) {
            throw unprocessable("Cannot mark release task done without a verify execution stage.");
          }
          assertReleaseEvidence();
          patch.executionState = approvedState;
          return {
            patch,
            decision: {
              stageId: activeStage.id,
              stageType: activeStage.type,
              outcome: "approved",
              body: input.commentBody.trim(),
            },
          };
        }

        const participant = selectStageParticipant(nextStage, {
          preferred: explicitAssignee,
          exclude: [
            existingState?.returnAssignee ?? null,
            ...excludedExecutors,
          ],
        });
        if (!participant) {
          throw unprocessable(`No eligible ${nextStage.type} participant is configured for this issue`);
        }

        buildPendingStagePatch({
          patch,
          previous: approvedState,
          policy: input.policy,
          stage: nextStage,
          participant,
          returnAssignee: safeReturnAssignee(existingState?.returnAssignee ?? currentAssignee, nextStage, input.issue, actor),
          reviewRequest: input.reviewRequest ?? null,
          ...(escalationTarget ? { escalationToParticipant: null } : {}),
        });
        return {
          patch,
          decision: {
            stageId: activeStage.id,
            stageType: activeStage.type,
            outcome: "approved",
            body: input.commentBody.trim(),
          },
          workflowControlledAssignment: true,
        };
      }

      if (
        input.allowBoardOverride &&
        requestedStatus &&
        requestedStatus !== "in_review" &&
        requestedStatus !== "in_progress" &&
        requestedStatus !== "blocked"
      ) {
        patch.executionState = null;
        return { patch };
      }

      if (requestedStatus && requestedStatus !== "in_review") {
        if (!input.commentBody?.trim()) {
          throw unprocessable(`Requesting changes requires a comment. ${STAGE_DECISION_COMMENT_HINT}`);
        }
        if (!existingState?.returnAssignee) {
          throw unprocessable("This execution stage has no return assignee");
        }
        const decision = {
          stageId: activeStage.id,
          stageType: activeStage.type,
          outcome: "changes_requested" as const,
          body: input.commentBody.trim(),
        };
        // Human decisions reset the round counter: the cap exists to stop
        // unattended agent↔agent ping-pong, not to limit human review.
        const actorIsHuman = actor?.type === "user";
        const nextRounds = actorIsHuman ? 0 : (existingState.changesRequestedCount ?? 0) + 1;
        if (!actorIsHuman && nextRounds >= resolveMaxReviewRounds(input.policy)) {
          const returnAgentId = existingState.returnAssignee?.type === "agent" ? existingState.returnAssignee.agentId : null;
          const escalationParticipant = resolveReviewEscalationParticipant(
            input.issue.defaultEscalationAgentIds
              ? { ...input.issue, defaultEscalationAgentIds: input.issue.defaultEscalationAgentIds.filter((id) => id !== returnAgentId) }
              : input.issue,
            input.policy,
            currentParticipant,
            principalsEqual(existingState.escalationToParticipant ?? null, currentParticipant) ? currentParticipant : null,
          );
          if (escalationParticipant) {
            // Keep the stage pending with the next technical reviewer. The
            // decision records the reason for escalation and its review cycle.
            buildPendingStagePatch({
              patch,
              previous: existingState,
              policy: input.policy,
              stage: activeStage,
              participant: escalationParticipant,
              returnAssignee: existingState.returnAssignee,
              reviewRequest: effectiveReviewRequest,
              reviewCycleId: existingState.reviewCycleId || `${input.issue.id ?? "issue"}:${activeStage.id}:${input.policy.reviewEscalationPolicy?.policyRevision ?? "legacy"}`,
              escalationPolicyRevision: input.policy.reviewEscalationPolicy?.policyRevision ?? null,
              escalationReason: "review_round_limit",
              escalationFromParticipant: currentParticipant,
              escalationToParticipant: escalationParticipant,
              // A technical reviewer starts with a fresh round budget, so the
              // next exhaustion advances the progression one step further.
              changesRequestedCount: escalationParticipant.type === "agent" ? 0 : nextRounds,
            });
            return {
              patch,
              decision,
              workflowControlledAssignment: true,
              ...(escalationParticipant.type === "user"
                ? { escalationMetric: "review_escalation_to_user_owner" as const }
                : {}),
            };
          }
          if (!input.policy.reviewEscalationPolicy && !input.issue.reviewEscalationPolicy && input.issue.defaultEscalationAgentIds) {
            // myrmidon(OPE-9031): chain computed and empty -> recovery card, the
            // stage is never handed to a human.
            const revision = "default-senior-chain";
            const reviewCycleId = existingState.reviewCycleId || `${input.issue.id ?? "issue"}:${activeStage.id}:${revision}`;
            buildPendingStagePatch({
              patch,
              previous: existingState,
              policy: input.policy,
              stage: activeStage,
              participant: currentParticipant,
              returnAssignee: existingState.returnAssignee,
              reviewRequest: effectiveReviewRequest,
              reviewCycleId,
              escalationPolicyRevision: revision,
              escalationReason: "review_round_limit",
              escalationFromParticipant: currentParticipant,
              escalationToParticipant: null,
              changesRequestedCount: nextRounds,
            });
            return {
              patch,
              decision,
              workflowControlledAssignment: true,
              escalationMetric: "review_escalation_to_user_owner" as const,
              recoveryInteraction: {
                idempotencyKey: `review-recovery:${input.issue.id}:${reviewCycleId}:${revision}`,
                queue: DEFAULT_ESCALATION_FALLBACK_QUEUE,
                title: "Review escalation needs recovery",
                summary: `No eligible senior agent was available; recovery is owned by ${DEFAULT_ESCALATION_FALLBACK_QUEUE}.`,
              },
            };
          }
          if (input.policy.reviewEscalationPolicy) {
            const reviewCycleId = existingState.reviewCycleId || `${input.issue.id ?? "issue"}:${activeStage.id}:${input.policy.reviewEscalationPolicy.policyRevision}`;
            buildPendingStagePatch({
              patch,
              previous: existingState,
              policy: input.policy,
              stage: activeStage,
              participant: currentParticipant,
              returnAssignee: existingState.returnAssignee,
              reviewRequest: effectiveReviewRequest,
              reviewCycleId,
              escalationPolicyRevision: input.policy.reviewEscalationPolicy.policyRevision,
              escalationReason: "review_round_limit",
              escalationFromParticipant: currentParticipant,
              escalationToParticipant: null,
              changesRequestedCount: nextRounds,
            });
            return {
              patch,
              decision,
              workflowControlledAssignment: true,
              // The recovery card is addressed to the human owner, so this
              // branch counts toward review_escalation_to_user_owner as well.
              escalationMetric: "review_escalation_to_user_owner" as const,
              recoveryInteraction: {
                idempotencyKey: `review-recovery:${input.issue.id}:${reviewCycleId}:${input.policy.reviewEscalationPolicy.policyRevision}`,
                queue: input.policy.reviewEscalationPolicy.fallbackQueue,
                title: "Review escalation needs recovery",
                summary: `No eligible technical reviewer was available; recovery is owned by ${input.policy.reviewEscalationPolicy.fallbackQueue}.`,
              },
            };
          }
        }
        patch.status = "in_progress";
        if (requestedAssigneePatchProvided) {
          Object.assign(patch, patchForPrincipal(explicitAssignee));
        } else {
          const safeAssignee = replaceTerminatedReturnAssignee(
            safeReturnAssignee(
              existingState.returnAssignee,
              activeStage,
              input.issue,
              actor,
            ),
            input.issue,
          );
          if (safeAssignee) Object.assign(patch, patchForPrincipal(safeAssignee));
        }
        patch.executionState = buildChangesRequestedState(existingState, activeStage, nextRounds);
        const replacedReturnAssignee = replaceTerminatedReturnAssignee(existingState.returnAssignee, input.issue);
        if (replacedReturnAssignee !== existingState.returnAssignee) {
          const changesRequestedState = buildChangesRequestedState(existingState, activeStage, nextRounds);
          patch.executionState = {
            ...changesRequestedState,
            returnAssignee: replacedReturnAssignee,
          };
        }
        return {
          patch,
          decision,
          workflowControlledAssignment: true,
        };
      }
    }

    const attemptedStageAdvance =
      (requestedStatus !== undefined && requestedStatus !== "in_review") ||
      (requestedAssigneePatchProvided && !principalsEqual(explicitAssignee, currentParticipant));
    const stageStateDrifted =
      input.issue.status !== "in_review" ||
      !principalsEqual(currentAssignee, currentParticipant) ||
      !principalsEqual(existingState?.currentParticipant ?? null, currentParticipant);

    if (input.allowBoardOverride && attemptedStageAdvance) {
      if (requestedStatus !== undefined && requestedStatus !== "in_review") {
        patch.executionState = null;
        return { patch };
      }
      // Assignee-only override: the issue stays in_review, so clearing the
      // execution state would strand it with no participant or return
      // assignment. Re-pend the stage when the board's chosen assignee is an
      // eligible stage participant; otherwise (unassign or a non-participant)
      // dissolve the review — storing an ineligible participant would be
      // silently replaced by the stage-membership repair on the next
      // transition.
      if (explicitAssignee && stageHasParticipant(activeStage, explicitAssignee)) {
        buildPendingStagePatch({
          patch,
          previous: existingState,
          policy: input.policy,
          stage: activeStage,
          participant: explicitAssignee,
          returnAssignee: safeReturnAssignee(existingState?.returnAssignee ?? currentAssignee, activeStage, input.issue, actor),
          reviewRequest: effectiveReviewRequest,
        });
        return { patch };
      }
      patch.executionState = null;
      if (input.issue.status === "in_review") {
        patch.status = "in_progress";
      }
      return { patch };
    }

    // Preserve drift repair for an idempotent update of the existing status and
    // assignee, but never silently replace a requested transition with review.
    const isDriftedNoOp = stageStateDrifted &&
      (requestedStatus === undefined || (requestedStatus === "in_progress" && input.issue.status === "in_progress")) &&
      (!requestedAssigneePatchProvided || principalsEqual(explicitAssignee, currentAssignee));
    if (attemptedStageAdvance && !isDriftedNoOp) {
      throw unprocessable("Only the active reviewer or approver can advance the current execution stage");
    }

    if (stageStateDrifted) {
      buildPendingStagePatch({
        patch,
        previous: existingState,
        policy: input.policy,
        stage: activeStage,
        participant: currentParticipant,
        returnAssignee: safeReturnAssignee(existingState?.returnAssignee ?? currentAssignee, activeStage, input.issue, actor),
        reviewRequest: effectiveReviewRequest,
      });
      return {
        patch,
        workflowControlledAssignment: true,
      };
    }

    return { patch };
  }

  const shouldStartWorkflow =
    requestedStatus === "done" ||
    requestedStatus === "in_review";

  if (!shouldStartWorkflow) {
    return { patch };
  }

  // A workflow whose execution already completed is terminal for approve/done:
  // closing the issue must not restart the chain at the first stage (#7893).
  if (requestedStatus === "done" && existingState?.status === COMPLETED_STATUS) {
    if (isRelease && !input.policy.stages.some((stage) =>
      stage.type === "verify" && existingState.completedStageIds.includes(stage.id),
    )) {
      throw unprocessable("Cannot mark release task done without a completed verify execution stage.");
    }
    assertReleaseEvidence();
    return { patch };
  }

  // OPE-12995: Release task gate for done status without verification.
  // A release task with code work products (e.g. pull requests) must pass through a verify stage,
  // unless explicitly configured with skip: true in its verify stage requirements.
  const hasVerifyStage = input.policy.stages.some((stage) => stage.type === "verify");
  const isVerifySkipped = input.policy.stages.some((stage) => stage.type === "verify" && stage.requirements?.skip === true);

  if (requestedStatus === "done" && isRelease && !hasVerifyStage && !isVerifySkipped) {
    throw unprocessable(
      "Cannot mark release task done without a verify execution stage. A release task requires an independent verification stage with deploy version and check method, or an explicit skip configuration.",
    );
  }

  let pendingStage =
    existingState?.status === CHANGES_REQUESTED_STATUS && currentStage
      ? currentStage
      : nextPendingStage(input.policy, existingState);
  if (!pendingStage) return { patch };

  // Keep the executor excluded even when it is not a safe return destination.
  const isReviewerRole = input.issue.assigneeAgentRole === "reviewer" || input.issue.assigneeAgentRole === "lead";
  const participantExclusion = isReviewerRole &&
    !existingState?.returnAssignee ? null : existingState?.returnAssignee ?? currentAssignee ?? actor;
  const returnAssignee = canAutoSkipPendingStage({ stage: pendingStage, returnAssignee: participantExclusion, requestedStatus, skipVerify: pendingStage.requirements?.skip === true })
    ? participantExclusion
    : safeReturnAssignee(
        participantExclusion,
        pendingStage,
        input.issue,
        actor,
      );
  const skippedStageIds = [...(existingState?.completedStageIds ?? [])];
  let participant = selectStageParticipant(pendingStage, {
    preferred:
      existingState?.status === CHANGES_REQUESTED_STATUS
        ? explicitAssignee ?? existingState.currentParticipant ?? null
        : explicitAssignee ?? input.restartPreferredParticipant ?? null,
    exclude: [
      pendingStage.type === "review"
        ? (returnAssignee ?? participantExclusion)
        : (pendingStage.participants.length === 1 && stageHasParticipant(pendingStage, participantExclusion)
            ? returnAssignee
            : participantExclusion),
      ...excludedExecutors,
    ],
    candidateLoads: input.candidateLoads,
  });
  while (!participant && canAutoSkipPendingStage({ stage: pendingStage, returnAssignee: participantExclusion, requestedStatus, skipVerify: pendingStage.requirements?.skip === true })) {
    skippedStageIds.push(pendingStage.id);
    pendingStage = nextPendingStage(
      input.policy,
      buildStateWithCompletedStages({
        previous: existingState,
        completedStageIds: skippedStageIds,
        returnAssignee,
      }),
    );
    if (!pendingStage) {
      assertReleaseEvidence();
      patch.executionState = buildSkippedStageCompletedState({
        previous: existingState,
        completedStageIds: skippedStageIds,
        returnAssignee,
      });
      return { patch };
    }
    participant = selectStageParticipant(pendingStage, {
      preferred:
        existingState?.status === CHANGES_REQUESTED_STATUS
          ? explicitAssignee ?? existingState.currentParticipant ?? null
          : explicitAssignee,
      exclude: [participantExclusion, ...excludedExecutors],
      candidateLoads: input.candidateLoads,
    });
  }
  if (!participant) {
    throw unprocessable(`No eligible ${pendingStage.type} participant is configured for this issue`);
  }

  buildPendingStagePatch({
    patch,
    previous:
      skippedStageIds.length === (existingState?.completedStageIds ?? []).length
        ? existingState
        : buildStateWithCompletedStages({
            previous: existingState,
            completedStageIds: skippedStageIds,
            returnAssignee,
          }),
    policy: input.policy,
    stage: pendingStage,
    participant,
    returnAssignee,
    reviewRequest: input.reviewRequest ?? null,
    // A resubmission can select a different participant from the stage roster.
    // Do not carry the old escalation assignment into that new pending stage.
    ...(existingState?.status === CHANGES_REQUESTED_STATUS &&
      !principalsEqual(existingState.escalationToParticipant ?? null, participant)
      ? { escalationToParticipant: null }
      : {}),
  });
  return {
    patch,
    workflowControlledAssignment: true,
  };
}

function applyMonitorTransition(input: TransitionInput, stagePatch: Record<string, unknown>) {
  const patch: Record<string, unknown> = {};
  const previousPolicy = input.previousPolicy ?? safeNormalizeIssueExecutionPolicy(input.issue.executionPolicy ?? null);
  const existingState = parseIssueExecutionState(input.issue.executionState);
  const currentMonitorState = derivePersistedMonitorState({
    issue: input.issue,
    state: existingState,
    policy: previousPolicy,
  });
  const nextStatus =
    typeof stagePatch.status === "string"
      ? (stagePatch.status as string)
      : input.requestedStatus ?? input.issue.status;
  const { assigneeAgentId, assigneeUserId } = nextAssigneeIds({
    issue: input.issue,
    requestedAssigneePatch: input.requestedAssigneePatch,
    stagePatch,
  });
  const stageState =
    stagePatch.executionState !== undefined
      ? parseIssueExecutionState(stagePatch.executionState)
      : existingState;
  // A blocked issue may keep an existing schedule, but a workflow override
  // must not create a new monitor while leaving it without an owner.
  const preservesExistingBlockedMonitor =
    nextStatus === "blocked" &&
    Boolean(input.issue.monitorNextCheckAt) &&
    !input.monitorExplicitlyUpdated;
  const invalidReason = input.policy?.monitor && !preservesExistingBlockedMonitor
    ? monitorClearReasonForIssue(nextStatus, assigneeAgentId, assigneeUserId)
    : null;

  let targetMonitorState = currentMonitorState;

  if (input.policy?.monitor) {
    if (invalidReason) {
      if (input.monitorExplicitlyUpdated) {
        throw unprocessable(MONITOR_INVALID_MESSAGE);
      }
      patch.executionPolicy = stripMonitorFromExecutionPolicy(input.policy);
      patch.monitorNextCheckAt = null;
      patch.monitorWakeRequestedAt = null;
      targetMonitorState = buildClearedMonitorState({
        previous: currentMonitorState,
        clearReason: invalidReason,
        clearedAt: new Date(),
      });
    } else {
      const exhaustedReason = exhaustedMonitorClearReason({
        monitor: input.policy.monitor,
        attemptCount: currentMonitorState?.attemptCount ?? 0,
        now: new Date(),
      });
      if (exhaustedReason) {
        if (input.monitorExplicitlyUpdated) {
          throw unprocessable(MONITOR_BOUNDS_EXHAUSTED_MESSAGE, { clearReason: exhaustedReason });
        }
        patch.executionPolicy = stripMonitorFromExecutionPolicy(input.policy);
        patch.monitorNextCheckAt = null;
        patch.monitorWakeRequestedAt = null;
        targetMonitorState = buildClearedMonitorState({
          previous: currentMonitorState,
          clearReason: exhaustedReason,
          clearedAt: new Date(),
        });
      } else {
        patch.monitorNextCheckAt = new Date(input.policy.monitor.nextCheckAt);
        patch.monitorWakeRequestedAt = null;
        patch.monitorNotes = input.policy.monitor.notes ?? null;
        patch.monitorScheduledBy = input.policy.monitor.scheduledBy;
        targetMonitorState = buildScheduledMonitorState(currentMonitorState, input.policy.monitor);
      }
    }
  } else if (previousPolicy?.monitor) {
    patch.monitorNextCheckAt = null;
    patch.monitorWakeRequestedAt = null;
    targetMonitorState = buildClearedMonitorState({
      previous: currentMonitorState,
      clearReason:
        input.monitorExplicitlyUpdated
          ? "manual"
          : monitorClearReasonForIssue(nextStatus, assigneeAgentId, assigneeUserId) ?? "manual",
      clearedAt: new Date(),
    });
  }

  // myrmidon(MON-RESTORE): a status-only clear also removes the policy object; preserve its notice.
  if (
    previousPolicy?.monitor &&
    !input.policy?.monitor &&
    currentMonitorState?.status === "scheduled" &&
    targetMonitorState?.status === "cleared"
  ) {
    patch.monitorClearNotice = {
      reason: targetMonitorState.clearReason,
      notes: currentMonitorState.notes,
    };
  }

  // myrmidon(MON-RESTORE): restore only invalid-status clears for an active agent assignment.
  if (
    !input.policy?.monitor &&
    currentMonitorState?.status === "cleared" &&
    currentMonitorState.clearReason === "invalid_status" &&
    (nextStatus === "in_progress" || nextStatus === "in_review") &&
    Boolean(assigneeAgentId) &&
    !assigneeUserId
  ) {
    const originalScheduledAt = currentMonitorState.nextScheduledAt;
    const lastTriggeredAt = currentMonitorState.lastTriggeredAt;
    const scheduleInterval = originalScheduledAt && lastTriggeredAt
      ? new Date(originalScheduledAt).getTime() - new Date(lastTriggeredAt).getTime()
      : 60 * 60 * 1000;
    const nextCheckAt = new Date(Date.now() + Math.max(0, scheduleInterval)).toISOString();
    const restoredMonitor: IssueExecutionMonitorPolicy = {
      nextCheckAt,
      notes: currentMonitorState.notes,
      scheduledBy: currentMonitorState.scheduledBy ?? "board",
      kind: currentMonitorState.kind,
      serviceName: currentMonitorState.serviceName,
      externalRef: currentMonitorState.externalRef,
      timeoutAt: currentMonitorState.timeoutAt,
      maxAttempts: currentMonitorState.maxAttempts,
      recoveryPolicy: currentMonitorState.recoveryPolicy,
    };
    // myrmidon(MON-RESTORE): recovery must not bypass monitor bounds.
    const exhaustedRestoreReason = exhaustedMonitorClearReason({
      monitor: restoredMonitor,
      attemptCount: currentMonitorState.attemptCount,
      now: new Date(),
    });
    if (exhaustedRestoreReason) {
      targetMonitorState = {
        ...currentMonitorState,
        clearReason: exhaustedRestoreReason,
      };
    } else {
      patch.executionPolicy = {
        ...(input.policy ?? previousPolicy ?? { mode: "normal", commentRequired: false, stages: [] }),
        monitor: restoredMonitor,
      };
      patch.monitorNextCheckAt = new Date(nextCheckAt);
      patch.monitorWakeRequestedAt = null;
      patch.monitorNotes = restoredMonitor.notes ?? null;
      patch.monitorScheduledBy = restoredMonitor.scheduledBy;
      targetMonitorState = buildScheduledMonitorState(currentMonitorState, restoredMonitor);
    }
  }

  // myrmidon(MON-RESTORE): send clear details out-of-band; the route strips this transient field.
  if (currentMonitorState?.status === "scheduled" && targetMonitorState?.status === "cleared") {
    patch.monitorClearNotice = {
      reason: targetMonitorState.clearReason,
      notes: currentMonitorState.notes,
    };
  }

  if (stagePatch.executionState !== undefined || !monitorStatesEqual(currentMonitorState, targetMonitorState)) {
    patch.executionState = executionStateWithMonitor(stageState, targetMonitorState);
    if (targetMonitorState) {
      patch.monitorAttemptCount = targetMonitorState.attemptCount;
    }
  }

  return patch;
}

export function buildInitialIssueMonitorFields(input: {
  policy: IssueExecutionPolicy | null;
  status: string;
  assigneeAgentId?: string | null;
  assigneeUserId?: string | null;
}) {
  if (!input.policy?.monitor) return {};
  if (!issueAllowsMonitor(input.status, input.assigneeAgentId ?? null, input.assigneeUserId ?? null)) {
    throw unprocessable(MONITOR_INVALID_MESSAGE);
  }
  const exhaustedReason = exhaustedMonitorClearReason({
    monitor: input.policy.monitor,
    attemptCount: 0,
    now: new Date(),
  });
  if (exhaustedReason) {
    throw unprocessable(MONITOR_BOUNDS_EXHAUSTED_MESSAGE, { clearReason: exhaustedReason });
  }

  const monitorState = buildScheduledMonitorState(null, input.policy.monitor);
  return {
    monitorNextCheckAt: new Date(input.policy.monitor.nextCheckAt),
    monitorWakeRequestedAt: null,
    monitorNotes: input.policy.monitor.notes ?? null,
    monitorScheduledBy: input.policy.monitor.scheduledBy,
    executionState: executionStateWithMonitor(null, monitorState) as Record<string, unknown> | null,
  };
}

export function buildIssueMonitorTriggeredPatch(input: {
  issue: IssueLike;
  policy: IssueExecutionPolicy | null;
  triggeredAt: Date;
}) {
  const existingState = parseIssueExecutionState(input.issue.executionState);
  const currentMonitorState = derivePersistedMonitorState({
    issue: input.issue,
    state: existingState,
    policy: input.policy,
  });
  const nextMonitorState = buildTriggeredMonitorState({
    previous: currentMonitorState,
    triggeredAt: input.triggeredAt,
  });

  return {
    executionPolicy: stripMonitorFromExecutionPolicy(input.policy) as Record<string, unknown> | null,
    executionState: executionStateWithMonitor(existingState, nextMonitorState) as Record<string, unknown> | null,
    monitorNextCheckAt: null,
    monitorWakeRequestedAt: null,
    monitorLastTriggeredAt: input.triggeredAt,
    monitorAttemptCount: nextMonitorState.attemptCount,
    monitorNotes: nextMonitorState.notes,
    monitorScheduledBy: nextMonitorState.scheduledBy,
  };
}

export function buildIssueMonitorClearedPatch(input: {
  issue: IssueLike;
  policy: IssueExecutionPolicy | null;
  clearReason: IssueExecutionMonitorClearReason;
  clearedAt?: Date;
}) {
  const existingState = parseIssueExecutionState(input.issue.executionState);
  const currentMonitorState = derivePersistedMonitorState({
    issue: input.issue,
    state: existingState,
    policy: input.policy,
  });
  const nextMonitorState = buildClearedMonitorState({
    previous: currentMonitorState,
    clearReason: input.clearReason,
    clearedAt: input.clearedAt ?? new Date(),
  });

  return {
    executionPolicy: stripMonitorFromExecutionPolicy(input.policy) as Record<string, unknown> | null,
    executionState: executionStateWithMonitor(existingState, nextMonitorState) as Record<string, unknown> | null,
    monitorNextCheckAt: null,
    monitorWakeRequestedAt: null,
  };
}

export function applyIssueExecutionPolicyTransition(input: TransitionInput): TransitionResult {
  const stageResult = applyIssueExecutionStageTransition(input);
  const monitorPatch = applyMonitorTransition(input, stageResult.patch);
  Object.assign(stageResult.patch, monitorPatch);
  return stageResult;
}

export function applyIssueMonitorPolicyTransition(input: TransitionInput): TransitionResult {
  return { patch: applyMonitorTransition(input, {}) };
}

/**
 * myrmidon(1.7-GOAL-JUDGE): applies a goal judge review round decision to
 * transition fields before or during a review stage transition.
 *
 * - return_to_executor: complete=false returns the task to in_progress with
 *   missing criteria comment and restores returnAssignee;
 * - escalate_to_reviewer: keeps/sets status in_review, assigns escalation participant
 *   if available, and records the score & missing report;
 * - pass / noop: proceeds to review stage without blocking.
 */
export function applyGoalJudgeDecisionToTransition(input: {
  issue: IssueLike;
  policy: IssueExecutionPolicy | null;
  decision: {
    kind: "pass" | "return_to_executor" | "escalate_to_reviewer" | "noop";
    patch?: Record<string, unknown>;
    commentBody?: string | null;
  };
}): {
  patch: Record<string, unknown>;
  commentBody: string | null;
  returnedToExecutor: boolean;
  escalated: boolean;
} {
  const { decision } = input;
  if (decision.kind === "return_to_executor") {
    return {
      patch: {
        status: "in_progress",
        ...(decision.patch ?? {}),
      },
      commentBody: decision.commentBody ?? null,
      returnedToExecutor: true,
      escalated: false,
    };
  }
  if (decision.kind === "escalate_to_reviewer") {
    return {
      patch: {
        status: "in_review",
        ...(decision.patch ?? {}),
      },
      commentBody: decision.commentBody ?? null,
      returnedToExecutor: false,
      escalated: true,
    };
  }
  return {
    patch: decision.patch ?? {},
    commentBody: decision.commentBody ?? null,
    returnedToExecutor: false,
    escalated: false,
  };
}
