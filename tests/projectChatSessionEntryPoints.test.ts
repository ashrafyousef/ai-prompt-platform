import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  requireUserIdWithWorkspace: vi.fn(),
  resolveProjectActorForUserId: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
  db: {
    chatSession: { findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn() },
    project: { findFirst: vi.fn(), findMany: vi.fn() },
    message: { findMany: vi.fn() },
    sharedChat: { create: vi.fn(), findFirst: vi.fn() },
  },
}));

vi.mock("next/server", () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      status: init?.status ?? 200,
      async json() {
        return body;
      },
    }),
  },
}));
vi.mock("next/navigation", () => ({ notFound: m.notFound }));
vi.mock("react-markdown", () => ({ default: () => null }));
vi.mock("@/lib/db", () => ({ db: m.db }));
vi.mock("@/lib/logger", () => ({ logJson: vi.fn() }));
vi.mock("@/lib/projectActorContext", () => ({ resolveProjectActorForUserId: m.resolveProjectActorForUserId }));
vi.mock("@/lib/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth")>();
  return { ...actual, requireUserIdWithWorkspace: m.requireUserIdWithWorkspace };
});

const owner = {
  userId: "u1",
  workspaceId: "ws-1",
  workspaceRole: "OWNER" as const,
  platformRole: "USER" as const,
  teamId: null,
};
const detached = { id: "s1", projectId: null, originProjectId: "p1" };
const quick = { id: "s1", projectId: null, originProjectId: null };

function req(url: string, body?: unknown) {
  const u = new URL(url);
  return { nextUrl: u, async json() { return body; } } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  m.requireUserIdWithWorkspace.mockResolvedValue({ userId: "u1" });
  m.resolveProjectActorForUserId.mockResolvedValue(owner);
});

describe("GET /api/chat/history", () => {
  it("denies reopening a detached project chat before any message query", async () => {
    m.db.chatSession.findFirst.mockResolvedValue(detached);
    const { GET } = await import("../app/api/chat/history/route");
    const res = await GET(req("http://x/api/chat/history?sessionId=s1"));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "This conversation is unavailable.", code: "project_chat_unavailable" });
    expect(m.db.message.findMany).not.toHaveBeenCalled();
  });

  it("still opens an ordinary quick chat", async () => {
    m.db.chatSession.findFirst.mockResolvedValue(quick);
    m.db.message.findMany.mockResolvedValue([]);
    const { GET } = await import("../app/api/chat/history/route");
    const res = await GET(req("http://x/api/chat/history?sessionId=s1"));
    expect(res.status).toBe(200);
    expect(m.db.message.findMany).toHaveBeenCalledTimes(1);
  });

  it("returns the identical generic 404 for missing, foreign-owned and inaccessible sessions", async () => {
    const { GET } = await import("../app/api/chat/history/route");
    const bodies: unknown[] = [];

    // missing and foreign-owned: the owner-scoped lookup finds nothing
    m.db.chatSession.findFirst.mockResolvedValue(null);
    const missing = await GET(req("http://x/api/chat/history?sessionId=nope"));
    expect(missing.status).toBe(404);
    bodies.push(await missing.json());
    expect(m.db.chatSession.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "nope", userId: "u1" } })
    );

    // inaccessible: detached project chat
    m.db.chatSession.findFirst.mockResolvedValue(detached);
    const denied = await GET(req("http://x/api/chat/history?sessionId=s1"));
    expect(denied.status).toBe(404);
    bodies.push(await denied.json());

    // inaccessible: project exists but the actor lost pilot authority
    m.db.chatSession.findFirst.mockResolvedValue({ id: "s1", projectId: "p1", originProjectId: "p1" });
    m.resolveProjectActorForUserId.mockResolvedValue({ ...owner, workspaceRole: "MEMBER", teamId: "team-a" });
    const revoked = await GET(req("http://x/api/chat/history?sessionId=s1"));
    expect(revoked.status).toBe(404);
    bodies.push(await revoked.json());

    expect(bodies[0]).toEqual({ error: "This conversation is unavailable.", code: "project_chat_unavailable" });
    expect(bodies[1]).toEqual(bodies[0]);
    expect(bodies[2]).toEqual(bodies[0]);
    expect(m.db.message.findMany).not.toHaveBeenCalled();
  });

  it("returns 200 with an empty list for an accessible chat that has no messages", async () => {
    m.db.chatSession.findFirst.mockResolvedValue(quick);
    m.db.message.findMany.mockResolvedValue([]);
    const { GET } = await import("../app/api/chat/history/route");
    const res = await GET(req("http://x/api/chat/history?sessionId=s1"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ messages: [] });
  });

  it("returns 200 with an empty list for an accessible, linked project chat with no messages", async () => {
    m.db.chatSession.findFirst.mockResolvedValue({ id: "s1", projectId: "p1", originProjectId: "p1" });
    m.db.project.findFirst.mockResolvedValue({ id: "p1", workspaceId: "ws-1", status: "ACTIVE", teamAssignments: [] });
    m.db.message.findMany.mockResolvedValue([]);
    const { GET } = await import("../app/api/chat/history/route");
    const res = await GET(req("http://x/api/chat/history?sessionId=s1"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ messages: [] });
  });

  it("omits detached and unreadable project chats from the session list and search", async () => {
    m.db.chatSession.findMany.mockResolvedValue([
      { id: "q", projectId: null, originProjectId: null },
      { id: "d", projectId: null, originProjectId: "p9" },
      { id: "l", projectId: "p1", originProjectId: "p1" },
    ]);
    m.db.project.findMany.mockResolvedValue([{ id: "p1", workspaceId: "ws-1", status: "ACTIVE", teamAssignments: [] }]);
    const { GET } = await import("../app/api/chat/history/route");
    const res = await GET(req("http://x/api/chat/history?search=campaign"));
    const body = await res.json();
    expect(body.sessions.map((s: { id: string }) => s.id)).toEqual(["q", "l"]);
  });
});

describe("POST /api/chat/share", () => {
  it.each([
    ["linked", { id: "s1", projectId: "p1", originProjectId: "p1" }],
    ["detached", detached],
  ])("blocks sharing a %s project conversation", async (_name, row) => {
    m.db.chatSession.findFirst.mockResolvedValue(row);
    const { POST } = await import("../app/api/chat/share/route");
    const res = await POST(req("http://x/api/chat/share", { sessionId: "s1" }));
    expect(res.status).toBe(403);
    expect(m.db.sharedChat.create).not.toHaveBeenCalled();
  });

  it("still shares an ordinary quick chat", async () => {
    m.db.chatSession.findFirst.mockResolvedValue(quick);
    m.db.sharedChat.create.mockResolvedValue({ id: "sh1", token: "t" });
    const { POST } = await import("../app/api/chat/share/route");
    const res = await POST(req("http://x/api/chat/share", { sessionId: "s1" }));
    expect(res.status).toBe(200);
    expect(m.db.sharedChat.create).toHaveBeenCalledTimes(1);
  });
});

describe("share page", () => {
  const props = { params: { id: "sh1" }, searchParams: { token: "t" } };

  function containsKey(value: unknown, key: string): boolean {
    if (!value || typeof value !== "object") return false;
    return Object.entries(value as Record<string, unknown>).some(
      ([k, v]) => k === key || containsKey(v, key)
    );
  }

  it.each([
    ["linked", { projectId: "p1", originProjectId: "p1" }],
    ["detached", { projectId: null, originProjectId: "p1" }],
  ])("refuses a %s project conversation before any message is queried", async (_name, refs) => {
    m.db.sharedChat.findFirst.mockResolvedValue({
      id: "sh1",
      session: { id: "s1", title: "T", ...refs },
    });
    const { default: SharePage } = await import("../app/share/[id]/page");
    await expect(SharePage(props)).rejects.toThrow("NEXT_NOT_FOUND");

    // The share lookup never asks for messages, and no message query is made at all.
    expect(m.db.sharedChat.findFirst).toHaveBeenCalledTimes(1);
    const lookupArgs = m.db.sharedChat.findFirst.mock.calls[0][0];
    expect(containsKey(lookupArgs, "messages")).toBe(false);
    expect(containsKey(lookupArgs, "include")).toBe(false);
    expect(m.db.message.findMany).not.toHaveBeenCalled();
  });

  it("does not query messages for an unknown, expired or mismatched token", async () => {
    m.db.sharedChat.findFirst.mockResolvedValue(null);
    const { default: SharePage } = await import("../app/share/[id]/page");
    await expect(SharePage(props)).rejects.toThrow("NEXT_NOT_FOUND");
    expect(m.db.message.findMany).not.toHaveBeenCalled();
  });

  it("still opens an ordinary shared quick chat, reading messages only after the origin check", async () => {
    m.db.sharedChat.findFirst.mockResolvedValue({
      id: "sh1",
      session: { id: "s1", title: "T", projectId: null, originProjectId: null },
    });
    m.db.message.findMany.mockResolvedValue([{ id: "m1", role: "user", content: "hello" }]);
    const { default: SharePage } = await import("../app/share/[id]/page");
    await expect(SharePage(props)).resolves.toBeTruthy();

    expect(m.db.message.findMany).toHaveBeenCalledWith({
      where: { sessionId: "s1" },
      orderBy: { createdAt: "asc" },
    });
    expect(m.db.sharedChat.findFirst.mock.invocationCallOrder[0]).toBeLessThan(
      m.db.message.findMany.mock.invocationCallOrder[0]
    );
  });
});

describe("PATCH /api/chat/title", () => {
  it("denies renaming a detached project chat", async () => {
    m.db.chatSession.findFirst.mockResolvedValue(detached);
    const { PATCH } = await import("../app/api/chat/title/route");
    const res = await PATCH(req("http://x/api/chat/title", { sessionId: "s1", title: "x" }));
    expect(res.status).toBe(404);
    expect(m.db.chatSession.update).not.toHaveBeenCalled();
  });

  it("returns the same generic 404 for a missing or foreign-owned session", async () => {
    m.db.chatSession.findFirst.mockResolvedValue(null);
    const { PATCH } = await import("../app/api/chat/title/route");
    const res = await PATCH(req("http://x/api/chat/title", { sessionId: "nope", title: "x" }));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "This conversation is unavailable.", code: "project_chat_unavailable" });
    expect(m.db.chatSession.update).not.toHaveBeenCalled();
  });

  it("still renames an ordinary quick chat", async () => {
    m.db.chatSession.findFirst.mockResolvedValue(quick);
    m.db.chatSession.update.mockResolvedValue({ id: "s1", title: "x" });
    const { PATCH } = await import("../app/api/chat/title/route");
    const res = await PATCH(req("http://x/api/chat/title", { sessionId: "s1", title: "x" }));
    expect(res.status).toBe(200);
  });
});
