import { redirect } from "next/navigation";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { db } from "@/lib/db";
import type { ProjectActorContext } from "@/lib/projectAccess";
import { serializeProjectReadViewer } from "@/lib/projectReadModel";

export type ProjectActor = ProjectActorContext & {
  userId: string;
  workspaceRole: "OWNER" | "ADMIN" | "MEMBER";
  platformRole: "USER" | "TEAM_LEAD" | "ADMIN";
};

export type ProjectSessionViewer = ReturnType<typeof serializeProjectReadViewer>;

/**
 * DB-backed projects layout gate.
 * - No session / Unauthorized → sign-in with /projects callback
 * - Forbidden (invalid actor) → /unauthorized
 * - Unexpected infrastructure/programming errors are rethrown (not treated as auth)
 */
export async function getProjectSessionOrRedirect(): Promise<{
  actor: ProjectActor;
  viewer: ProjectSessionViewer;
}> {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    redirect("/sign-in?callbackUrl=%2Fprojects");
  }

  try {
    const actor = await requireProjectActorContext();
    return {
      actor,
      viewer: serializeProjectReadViewer(actor),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "";

    if (message === "Unauthorized") {
      redirect("/sign-in?callbackUrl=%2Fprojects");
    }

    if (message === "Forbidden") {
      redirect("/unauthorized");
    }

    throw error;
  }
}

/**
 * DB-backed project authorization actor resolved from one consistent User query.
 * - Active WorkspaceMember only (earliest by createdAt, id)
 * - teamId from WorkspaceMember.teamId + nested Team metadata only
 * - Never User.teamId / JWT team
 * - Genuine null teamId remains null
 * - Invalid non-null Team → Forbidden (never coerced to null)
 */
export async function requireProjectActorContext(): Promise<ProjectActor> {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    throw new Error("Unauthorized");
  }

  return resolveProjectActorForUserId(session.user.id);
}

/**
 * Same DB-backed resolution as {@link requireProjectActorContext}, keyed by an already
 * authenticated user id. Used by server code that has a userId but no request session
 * (for example the chat access gate). Throws Forbidden for invalid actors.
 */
export async function resolveProjectActorForUserId(userId: string): Promise<ProjectActor> {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      role: true,
      workspaceMembers: {
        where: { isActive: true },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        take: 1,
        select: {
          id: true,
          workspaceId: true,
          role: true,
          teamId: true,
          team: {
            select: {
              id: true,
              workspaceId: true,
              isArchived: true,
            },
          },
        },
      },
    },
  });

  if (!user) {
    throw new Error("Forbidden");
  }

  const membership = user.workspaceMembers[0];
  if (!membership?.workspaceId || !membership.role) {
    throw new Error("Forbidden");
  }

  let teamId: string | null = null;

  if (membership.teamId) {
    const team = membership.team;
    const teamValid =
      team != null &&
      team.id === membership.teamId &&
      team.workspaceId === membership.workspaceId &&
      team.isArchived === false;

    if (!teamValid) {
      throw new Error("Forbidden");
    }

    teamId = team.id;
  }

  return {
    userId: user.id,
    workspaceId: membership.workspaceId,
    workspaceRole: membership.role,
    platformRole: user.role,
    teamId,
  };
}
