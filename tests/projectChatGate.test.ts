import { beforeEach, describe, expect, it, vi } from "vitest";

const { db, resolveProjectActorForUserId, logJson } = vi.hoisted(() => ({
  db: {
    chatSession: { findFirst: vi.fn() },
    project: { findFirst: vi.fn(), findMany: vi.fn() },
  },
  resolveProjectActorForUserId: vi.fn(),
  logJson: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ db }));
vi.mock("@/lib/logger", () => ({ logJson }));
vi.mock("@/lib/projectActorContext", () => ({ resolveProjectActorForUserId }));

import {
  ProjectChatUnavailableError,
  assertProjectChatGateResultFor,
  filterSessionsForProjectAccess,
  isProjectConversation,
  resolveProjectChatAccess,
} from "@/lib/projectChatGate";

const owner = {
  userId: "u1",
  workspaceId: "ws-1",
  workspaceRole: "OWNER" as const,
  platformRole: "USER" as const,
  teamId: null,
};
const member = { ...owner, workspaceRole: "MEMBER" as const, teamId: "team-a" };

function session(over: Partial<{ projectId: string | null; originProjectId: string | null }> = {}) {
  return { id: "s1", projectId: null, originProjectId: null, ...over };
}
function project(over: Partial<{ id: string; status: string }> = {}) {
  return { id: "p1", workspaceId: "ws-1", status: "ACTIVE", teamAssignments: [], ...over };
}

describe("resolveProjectChatAccess", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolveProjectActorForUserId.mockResolvedValue(owner);
  });

  it("raises the generic unavailable error for a missing or foreign-owned session", async () => {
    db.chatSession.findFirst.mockResolvedValue(null);
    for (const purpose of ["send", "read"] as const) {
      await expect(
        resolveProjectChatAccess({ userId: "u1", sessionId: "s1", purpose })
      ).rejects.toBeInstanceOf(ProjectChatUnavailableError);
    }
    // Ownership is part of the lookup, so a foreign-owned session is the same as a missing one.
    expect(db.chatSession.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "s1", userId: "u1" } })
    );
    expect(db.project.findFirst).not.toHaveBeenCalled();
    expect(resolveProjectActorForUserId).not.toHaveBeenCalled();
  });

  it("lets an ordinary quick chat through without any project or actor lookup", async () => {
    db.chatSession.findFirst.mockResolvedValue(session());
    const result = await resolveProjectChatAccess({ userId: "u1", sessionId: "s1", purpose: "send" });
    expect(result.mode).toBe("none");
    expect(db.project.findFirst).not.toHaveBeenCalled();
    expect(resolveProjectActorForUserId).not.toHaveBeenCalled();
  });

  it("allows a linked chat for a manager on an active project", async () => {
    db.chatSession.findFirst.mockResolvedValue(session({ projectId: "p1", originProjectId: "p1" }));
    db.project.findFirst.mockResolvedValue(project());
    const result = await resolveProjectChatAccess({ userId: "u1", sessionId: "s1", purpose: "send" });
    expect(result).toMatchObject({ mode: "project", projectId: "p1", userId: "u1", sessionId: "s1" });
    expect(db.project.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "p1", workspaceId: "ws-1" } })
    );
  });

  it("treats a legacy linked chat with no marker as linked", async () => {
    db.chatSession.findFirst.mockResolvedValue(session({ projectId: "p1", originProjectId: null }));
    db.project.findFirst.mockResolvedValue(project());
    await expect(
      resolveProjectChatAccess({ userId: "u1", sessionId: "s1", purpose: "send" })
    ).resolves.toMatchObject({ mode: "project" });
  });

  it("denies a detached project chat (project deleted, no injection ever happened)", async () => {
    db.chatSession.findFirst.mockResolvedValue(session({ projectId: null, originProjectId: "p1" }));
    for (const purpose of ["send", "read"] as const) {
      await expect(
        resolveProjectChatAccess({ userId: "u1", sessionId: "s1", purpose })
      ).rejects.toBeInstanceOf(ProjectChatUnavailableError);
    }
    expect(db.project.findFirst).not.toHaveBeenCalled();
  });

  it("denies and logs when projectId and originProjectId disagree", async () => {
    db.chatSession.findFirst.mockResolvedValue(session({ projectId: "p1", originProjectId: "p2" }));
    await expect(
      resolveProjectChatAccess({ userId: "u1", sessionId: "s1", purpose: "read" })
    ).rejects.toBeInstanceOf(ProjectChatUnavailableError);
    expect(logJson).toHaveBeenCalledWith("warn", expect.objectContaining({ status: "origin_discrepancy" }));
    expect(db.project.findFirst).not.toHaveBeenCalled();
  });

  it("denies a project that is gone or outside the actor's workspace", async () => {
    db.chatSession.findFirst.mockResolvedValue(session({ projectId: "p1", originProjectId: "p1" }));
    db.project.findFirst.mockResolvedValue(null);
    await expect(
      resolveProjectChatAccess({ userId: "u1", sessionId: "s1", purpose: "send" })
    ).rejects.toBeInstanceOf(ProjectChatUnavailableError);
  });

  it("enforces pilot manager authority independently of project read access", async () => {
    db.chatSession.findFirst.mockResolvedValue(session({ projectId: "p1", originProjectId: "p1" }));
    db.project.findFirst.mockResolvedValue(project());
    resolveProjectActorForUserId.mockResolvedValue(member);
    await expect(
      resolveProjectChatAccess({ userId: "u1", sessionId: "s1", purpose: "read" })
    ).rejects.toBeInstanceOf(ProjectChatUnavailableError);
    expect(db.project.findFirst).not.toHaveBeenCalled();
  });

  it("denies when the actor can no longer be resolved (revoked membership)", async () => {
    db.chatSession.findFirst.mockResolvedValue(session({ projectId: "p1", originProjectId: "p1" }));
    resolveProjectActorForUserId.mockRejectedValue(new Error("Forbidden"));
    await expect(
      resolveProjectChatAccess({ userId: "u1", sessionId: "s1", purpose: "send" })
    ).rejects.toBeInstanceOf(ProjectChatUnavailableError);
  });

  it("blocks sends on an archived project but follows the archive-view option for reads", async () => {
    db.chatSession.findFirst.mockResolvedValue(session({ projectId: "p1", originProjectId: "p1" }));
    db.project.findFirst.mockResolvedValue(project({ status: "ARCHIVED" }));
    await expect(
      resolveProjectChatAccess({ userId: "u1", sessionId: "s1", purpose: "send" })
    ).rejects.toBeInstanceOf(ProjectChatUnavailableError);
    await expect(
      resolveProjectChatAccess({ userId: "u1", sessionId: "s1", purpose: "read" })
    ).resolves.toMatchObject({ mode: "project" });
  });

  it("uses one generic error for every denial", async () => {
    const messages = new Set<string>();
    const cases = [
      session({ projectId: null, originProjectId: "p1" }),
      session({ projectId: "p1", originProjectId: "p2" }),
      session({ projectId: "p1", originProjectId: "p1" }),
    ];
    for (const row of cases) {
      db.chatSession.findFirst.mockResolvedValue(row);
      db.project.findFirst.mockResolvedValue(null);
      try {
        await resolveProjectChatAccess({ userId: "u1", sessionId: "s1", purpose: "send" });
      } catch (error) {
        messages.add((error as Error).message);
      }
    }
    expect(messages.size).toBe(1);
  });
});

describe("assertProjectChatGateResultFor", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.chatSession.findFirst.mockResolvedValue(session());
  });

  it("accepts only the result issued for the same user, session and purpose", async () => {
    const result = await resolveProjectChatAccess({ userId: "u1", sessionId: "s1", purpose: "send" });
    expect(() => assertProjectChatGateResultFor(result, { userId: "u1", sessionId: "s1", purpose: "send" })).not.toThrow();
    expect(() => assertProjectChatGateResultFor(result, { userId: "u2", sessionId: "s1" })).toThrow(ProjectChatUnavailableError);
    expect(() => assertProjectChatGateResultFor(result, { userId: "u1", sessionId: "s2" })).toThrow(ProjectChatUnavailableError);
    expect(() => assertProjectChatGateResultFor(result, { userId: "u1", sessionId: "s1", purpose: "read" })).toThrow(ProjectChatUnavailableError);
  });

  it("rejects missing and hand-built results", () => {
    expect(() => assertProjectChatGateResultFor(undefined, { userId: "u1", sessionId: "s1" })).toThrow(ProjectChatUnavailableError);
    const forged = { userId: "u1", sessionId: "s1", purpose: "send", mode: "none", projectId: null, actor: null };
    expect(() => assertProjectChatGateResultFor(forged as never, { userId: "u1", sessionId: "s1" })).toThrow(ProjectChatUnavailableError);
  });
});

describe("filterSessionsForProjectAccess", () => {
  const quick = { id: "q", projectId: null, originProjectId: null };
  const linked = { id: "l", projectId: "p1", originProjectId: "p1" };
  const detached = { id: "d", projectId: null, originProjectId: "p9" };
  const conflict = { id: "c", projectId: "p1", originProjectId: "p2" };
  const archived = { id: "a", projectId: "p3", originProjectId: "p3" };
  const foreign = { id: "f", projectId: "p4", originProjectId: "p4" };

  beforeEach(() => {
    vi.clearAllMocks();
    resolveProjectActorForUserId.mockResolvedValue(owner);
  });

  it("returns quick-only lists untouched with no lookups", async () => {
    const list = [quick];
    await expect(filterSessionsForProjectAccess("u1", list)).resolves.toBe(list);
    expect(resolveProjectActorForUserId).not.toHaveBeenCalled();
  });

  it("keeps quick chats and readable project chats, drops detached, conflicting and unreadable ones", async () => {
    db.project.findMany.mockResolvedValue([
      project({ id: "p1" }),
      project({ id: "p3", status: "ARCHIVED" }),
    ]);
    const result = await filterSessionsForProjectAccess("u1", [quick, linked, detached, conflict, archived, foreign]);
    expect(result.map((s) => s.id)).toEqual(["q", "l", "a"]);
    expect(db.project.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ["p1", "p3", "p4"] }, workspaceId: "ws-1" } })
    );
  });

  it("falls back to quick chats only when the actor lacks pilot authority", async () => {
    resolveProjectActorForUserId.mockResolvedValue(member);
    const result = await filterSessionsForProjectAccess("u1", [quick, linked, detached]);
    expect(result.map((s) => s.id)).toEqual(["q"]);
    expect(db.project.findMany).not.toHaveBeenCalled();
  });

  it("isProjectConversation recognizes both references", () => {
    expect(isProjectConversation(quick)).toBe(false);
    expect(isProjectConversation(linked)).toBe(true);
    expect(isProjectConversation(detached)).toBe(true);
  });
});
