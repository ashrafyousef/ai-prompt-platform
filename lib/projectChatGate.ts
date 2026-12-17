import { db } from "@/lib/db";
import { logJson } from "@/lib/logger";
import {
  canManageProjectForActor,
  canViewProjectForActor,
  projectTeamAssignmentAccessSelect,
  toProjectAccessTargetFromAssignments,
} from "@/lib/projectAccess";
import { resolveProjectActorForUserId, type ProjectActor } from "@/lib/projectActorContext";

/**
 * Slice 0: one shared authorization gate for conversations that belong to a project.
 *
 * Project origin is read from the session itself (`projectId`, falling back to the durable
 * `originProjectId` marker), never from whether the model received project material:
 *
 *   projectId  originProjectId  result
 *   ---------  ---------------  ---------------------------------------------------------
 *   set        null or equal    normal project rules (actor, workspace, authority, status)
 *   set        different        discrepancy: denied until resolved (and logged)
 *   null       set              detached project chat (project deleted): denied
 *   null       null             ordinary quick chat: unchanged
 *
 * Denials are deliberately indistinguishable to the caller (one generic error).
 */

export const PROJECT_CHAT_UNAVAILABLE_MESSAGE = "This conversation is unavailable.";
export const PROJECT_CHAT_UNAVAILABLE_CODE = "project_chat_unavailable";

export class ProjectChatUnavailableError extends Error {
  readonly code = PROJECT_CHAT_UNAVAILABLE_CODE;
  constructor() {
    super(PROJECT_CHAT_UNAVAILABLE_MESSAGE);
    this.name = "ProjectChatUnavailableError";
  }
}

export type ProjectChatPurpose = "send" | "read";

const GATE_RESULT = Symbol("projectChatGateResult");

export type ProjectChatGateResult = {
  readonly [GATE_RESULT]: true;
  readonly userId: string;
  readonly sessionId: string;
  readonly purpose: ProjectChatPurpose;
  readonly mode: "none" | "project";
  readonly projectId: string | null;
  readonly actor: ProjectActor | null;
};

function issue(
  input: Omit<ProjectChatGateResult, typeof GATE_RESULT>
): ProjectChatGateResult {
  return Object.freeze({ ...input, [GATE_RESULT]: true as const });
}

/**
 * Downstream code (the orchestrator) must receive the exact result issued for the actor
 * and session it is processing. A result for another user or session is rejected.
 */
export function assertProjectChatGateResultFor(
  result: ProjectChatGateResult | undefined | null,
  expected: { userId: string; sessionId: string; purpose?: ProjectChatPurpose }
): asserts result is ProjectChatGateResult {
  if (
    !result ||
    result[GATE_RESULT] !== true ||
    result.userId !== expected.userId ||
    result.sessionId !== expected.sessionId ||
    (expected.purpose !== undefined && result.purpose !== expected.purpose)
  ) {
    throw new ProjectChatUnavailableError();
  }
}

type SessionProjectRefs = {
  projectId: string | null;
  originProjectId: string | null;
};

export function isProjectConversation(session: SessionProjectRefs): boolean {
  return Boolean(session.projectId || session.originProjectId);
}

function hasConflictingRefs(session: SessionProjectRefs): boolean {
  return Boolean(
    session.projectId &&
      session.originProjectId &&
      session.projectId !== session.originProjectId
  );
}

const projectAccessSelect = {
  id: true,
  workspaceId: true,
  status: true,
  teamAssignments: { select: projectTeamAssignmentAccessSelect },
} as const;

async function resolveManagerActor(userId: string): Promise<ProjectActor | null> {
  try {
    const actor = await resolveProjectActorForUserId(userId);
    // Pilot authority is enforced independently of general project read access.
    return canManageProjectForActor(actor) ? actor : null;
  } catch {
    return null;
  }
}

/**
 * Verifies session ownership and current workspace/project authority.
 * - "send": archived projects are denied.
 * - "read": archived projects follow the existing archive-view option.
 * Missing, foreign-owned and denied sessions all raise the same generic unavailable error.
 */
export async function resolveProjectChatAccess(params: {
  userId: string;
  sessionId: string;
  purpose: ProjectChatPurpose;
}): Promise<ProjectChatGateResult> {
  const { userId, sessionId, purpose } = params;

  const session = await db.chatSession.findFirst({
    where: { id: sessionId, userId },
    select: { id: true, projectId: true, originProjectId: true },
  });
  // Missing and foreign-owned sessions are indistinguishable from denied project chats.
  if (!session) throw new ProjectChatUnavailableError();

  if (!isProjectConversation(session)) {
    return issue({ userId, sessionId, purpose, mode: "none", projectId: null, actor: null });
  }

  if (hasConflictingRefs(session)) {
    logJson("warn", {
      route: "projectChatGate",
      status: "origin_discrepancy",
      sessionId,
    });
    throw new ProjectChatUnavailableError();
  }

  // Detached project chat: the project is gone but the origin marker remains.
  if (!session.projectId) throw new ProjectChatUnavailableError();

  const actor = await resolveManagerActor(userId);
  if (!actor) throw new ProjectChatUnavailableError();

  const project = await db.project.findFirst({
    where: { id: session.projectId, workspaceId: actor.workspaceId },
    select: projectAccessSelect,
  });
  if (!project) throw new ProjectChatUnavailableError();

  const allowed = canViewProjectForActor(
    actor,
    toProjectAccessTargetFromAssignments(project, project.teamAssignments),
    { includeArchivedProjects: purpose === "read" }
  );
  if (!allowed) throw new ProjectChatUnavailableError();

  return issue({
    userId,
    sessionId,
    purpose,
    mode: "project",
    projectId: project.id,
    actor,
  });
}

/**
 * Session-list filter: quick chats pass untouched; project and detached chats appear only
 * while the actor can currently read the project with pilot authority.
 */
export async function filterSessionsForProjectAccess<T extends SessionProjectRefs>(
  userId: string,
  sessions: T[]
): Promise<T[]> {
  if (!sessions.some(isProjectConversation)) return sessions;

  const quickOnly = () => sessions.filter((s) => !isProjectConversation(s));

  const actor = await resolveManagerActor(userId);
  if (!actor) return quickOnly();

  const candidateIds = Array.from(
    new Set(
      sessions
        .filter((s) => s.projectId && !hasConflictingRefs(s))
        .map((s) => s.projectId as string)
    )
  );
  const readable = new Set<string>();
  if (candidateIds.length > 0) {
    const projects = await db.project.findMany({
      where: { id: { in: candidateIds }, workspaceId: actor.workspaceId },
      select: projectAccessSelect,
    });
    for (const project of projects) {
      if (
        canViewProjectForActor(
          actor,
          toProjectAccessTargetFromAssignments(project, project.teamAssignments),
          { includeArchivedProjects: true }
        )
      ) {
        readable.add(project.id);
      }
    }
  }

  return sessions.filter((s) => {
    if (!isProjectConversation(s)) return true;
    return Boolean(s.projectId && !hasConflictingRefs(s) && readable.has(s.projectId));
  });
}
