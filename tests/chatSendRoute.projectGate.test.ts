import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  getServerSession: vi.fn(),
  checkRateLimit: vi.fn(),
  getGovernedModelsForUser: vi.fn(),
  assertUserWithinSoftTokenLimit: vi.fn(),
  assertModelAccessForRole: vi.fn(),
  assertGovernedModelSessionAccessible: vi.fn(),
  prepareOrchestrator: vi.fn(),
  streamChatCompletion: vi.fn(),
  resolveProjectActorForUserId: vi.fn(),
  readFile: vi.fn(),
  logJson: vi.fn(),
  db: {
    chatSession: { findFirst: vi.fn() },
    project: { findFirst: vi.fn() },
    message: { findFirst: vi.fn(), update: vi.fn(), updateMany: vi.fn(), create: vi.fn(), findMany: vi.fn() },
    $transaction: vi.fn(),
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
vi.mock("next-auth", () => ({ getServerSession: m.getServerSession }));
vi.mock("fs/promises", () => ({ readFile: m.readFile }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: m.checkRateLimit }));
vi.mock("@/lib/usage", () => ({
  getGovernedModelsForUser: m.getGovernedModelsForUser,
  assertUserWithinSoftTokenLimit: m.assertUserWithinSoftTokenLimit,
  assertModelAccessForRole: m.assertModelAccessForRole,
}));
vi.mock("@/lib/agentModelGovernance", () => ({
  assertGovernedModelSessionAccessible: m.assertGovernedModelSessionAccessible,
}));
vi.mock("@/lib/orchestration/chatOrchestrator", () => ({
  applyFirstTurnTitleFallback: vi.fn(),
  charEstimateFromMessages: vi.fn(() => 42),
  finalizeAssistantMessage: vi.fn(),
  prepareOrchestrator: m.prepareOrchestrator,
}));
vi.mock("@/lib/openai/client", () => ({
  LlmRequestFailedError: class extends Error {},
  streamChatCompletion: m.streamChatCompletion,
}));
vi.mock("@/lib/logger", () => ({ logJson: m.logJson }));
vi.mock("@/lib/sentry", () => ({ captureError: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: m.db }));
vi.mock("@/lib/projectActorContext", () => ({
  resolveProjectActorForUserId: m.resolveProjectActorForUserId,
}));

const owner = {
  userId: "user-1",
  workspaceId: "ws-1",
  workspaceRole: "OWNER" as const,
  platformRole: "USER" as const,
  teamId: null,
};

async function invoke(payload: Record<string, unknown> = {}) {
  const { POST } = await import("../app/api/chat/send/route");
  return POST({
    signal: { aborted: false, addEventListener: vi.fn() },
    async json() {
      return { sessionId: "s1", agentId: "agent-1", text: "Hello", modelRoutingMode: "manual", ...payload };
    },
  } as never);
}

const requestKinds: Array<[string, Record<string, unknown>]> = [
  ["send", {}],
  ["regenerate", { regenOfId: "m-1" }],
  ["retry", { retryOfAssistantMessageId: "m-2" }],
  ["edit", { editedFromId: "m-3" }],
];

function expectNothingDownstream() {
  expect(m.prepareOrchestrator).not.toHaveBeenCalled();
  expect(m.streamChatCompletion).not.toHaveBeenCalled();
  expect(m.assertUserWithinSoftTokenLimit).not.toHaveBeenCalled();
  expect(m.readFile).not.toHaveBeenCalled();
  expect(m.db.message.findFirst).not.toHaveBeenCalled();
  expect(m.db.message.findMany).not.toHaveBeenCalled();
  expect(m.db.message.create).not.toHaveBeenCalled();
  expect(m.db.$transaction).not.toHaveBeenCalled();
}

describe("POST /api/chat/send project gate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.getServerSession.mockResolvedValue({ user: { id: "user-1", role: "USER", teamId: null } });
    m.checkRateLimit.mockResolvedValue({ allowed: true });
    m.resolveProjectActorForUserId.mockResolvedValue(owner);
  });

  describe.each(requestKinds)("%s", (_kind, extra) => {
    it("denies a detached project chat generically before any content lookup or provider call", async () => {
      m.db.chatSession.findFirst.mockResolvedValue({ id: "s1", projectId: null, originProjectId: "p1" });
      const res = await invoke(extra);
      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body).toEqual({ error: "This conversation is unavailable.", code: "project_chat_unavailable" });
      expectNothingDownstream();
    });

    it("denies after membership or authority is revoked", async () => {
      m.db.chatSession.findFirst.mockResolvedValue({ id: "s1", projectId: "p1", originProjectId: "p1" });
      m.resolveProjectActorForUserId.mockResolvedValue({ ...owner, workspaceRole: "MEMBER", teamId: "team-a" });
      const res = await invoke(extra);
      expect(res.status).toBe(404);
      expectNothingDownstream();
    });

    it("denies a project that has been archived", async () => {
      m.db.chatSession.findFirst.mockResolvedValue({ id: "s1", projectId: "p1", originProjectId: "p1" });
      m.db.project.findFirst.mockResolvedValue({ id: "p1", workspaceId: "ws-1", status: "ARCHIVED", teamAssignments: [] });
      const res = await invoke(extra);
      expect(res.status).toBe(404);
      expectNothingDownstream();
    });

    it("never reveals project identity in the denial body", async () => {
      m.db.chatSession.findFirst.mockResolvedValue({ id: "s1", projectId: null, originProjectId: "secret-project" });
      const res = await invoke(extra);
      expect(JSON.stringify(await res.json())).not.toContain("secret-project");
    });
  });

  it("passes the issued gate result for the exact user and session into the orchestrator", async () => {
    m.db.chatSession.findFirst.mockResolvedValue({ id: "s1", projectId: null, originProjectId: null });
    m.assertUserWithinSoftTokenLimit.mockResolvedValue(undefined);
    m.getGovernedModelsForUser.mockResolvedValue({ models: [], snapshot: { user: { status: "ok" } } });
    m.prepareOrchestrator.mockRejectedValue(new Error("stop here"));
    await invoke();
    expect(m.prepareOrchestrator).toHaveBeenCalledTimes(1);
    const arg = m.prepareOrchestrator.mock.calls[0][0];
    expect(arg.projectChatAccess).toMatchObject({ userId: "user-1", sessionId: "s1", mode: "none" });
  });

  it("rejects an edit reference that does not belong to this session and user", async () => {
    m.db.chatSession.findFirst.mockResolvedValue({ id: "s1", projectId: null, originProjectId: null });
    m.db.message.findFirst.mockResolvedValue(null);
    const res = await invoke({ editedFromId: "foreign-message" });
    expect(res.status).toBe(400);
    expect(m.db.message.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "foreign-message", sessionId: "s1", userId: "user-1" } })
    );
    expect(m.prepareOrchestrator).not.toHaveBeenCalled();
  });
});

describe("Slice 0 stays active whatever the Slice 1 flag says", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.getServerSession.mockResolvedValue({ user: { id: "user-1", role: "USER", teamId: null } });
    m.checkRateLimit.mockResolvedValue({ allowed: true });
    m.resolveProjectActorForUserId.mockResolvedValue(owner);
  });

  it.each([undefined, "false", "true", "0", "1"])("denies a detached project chat with PROJECT_CONTEXT_ENABLED=%s", async (value) => {
    const previous = process.env.PROJECT_CONTEXT_ENABLED;
    if (value === undefined) delete process.env.PROJECT_CONTEXT_ENABLED;
    else process.env.PROJECT_CONTEXT_ENABLED = value;
    try {
      m.db.chatSession.findFirst.mockResolvedValue({ id: "s1", projectId: null, originProjectId: "p1" });
      const res = await invoke({ regenOfId: "m-1" });
      expect(res.status).toBe(404);
      expectNothingDownstream();
    } finally {
      if (previous === undefined) delete process.env.PROJECT_CONTEXT_ENABLED;
      else process.env.PROJECT_CONTEXT_ENABLED = previous;
    }
  });
});
