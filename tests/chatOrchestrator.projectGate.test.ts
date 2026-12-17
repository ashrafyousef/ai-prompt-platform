import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  createChatCompletion: vi.fn(),
  resolveWorkspaceAccessForUser: vi.fn(),
  db: {
    chatSession: { findFirst: vi.fn(), update: vi.fn() },
    agentConfig: { findFirst: vi.fn() },
    message: { create: vi.fn(), findMany: vi.fn(), count: vi.fn() },
  },
}));

vi.mock("@/lib/db", () => ({ db: m.db }));
vi.mock("@/lib/openai/client", () => ({
  createChatCompletion: m.createChatCompletion,
  resolveModelName: vi.fn((v?: string) => v ?? "model"),
}));
vi.mock("@/lib/workspaceAccess", () => ({
  resolveWorkspaceAccessForUser: m.resolveWorkspaceAccessForUser,
}));

import { prepareOrchestrator } from "@/lib/orchestration/chatOrchestrator";
import { ProjectChatUnavailableError, resolveProjectChatAccess } from "@/lib/projectChatGate";

const base = { userId: "u1", sessionId: "s1", agentId: "a1", text: "hello" };

function expectNoWork() {
  expect(m.resolveWorkspaceAccessForUser).not.toHaveBeenCalled();
  expect(m.db.chatSession.findFirst).not.toHaveBeenCalled();
  expect(m.db.agentConfig.findFirst).not.toHaveBeenCalled();
  expect(m.db.message.create).not.toHaveBeenCalled();
  expect(m.db.message.findMany).not.toHaveBeenCalled();
  expect(m.db.chatSession.update).not.toHaveBeenCalled();
  expect(m.createChatCompletion).not.toHaveBeenCalled();
}

describe("prepareOrchestrator gate verification", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("refuses to start without a gate result, before any insert, history load, summary or provider call", async () => {
    await expect(prepareOrchestrator({ ...base } as never)).rejects.toBeInstanceOf(ProjectChatUnavailableError);
    expectNoWork();
  });

  it("refuses a hand-built gate result", async () => {
    const forged = { userId: "u1", sessionId: "s1", purpose: "send", mode: "none", projectId: null, actor: null };
    await expect(prepareOrchestrator({ ...base, projectChatAccess: forged } as never)).rejects.toBeInstanceOf(ProjectChatUnavailableError);
    expectNoWork();
  });

  it("refuses a gate result issued for a different session or user", async () => {
    m.db.chatSession.findFirst.mockResolvedValue({ id: "other", projectId: null, originProjectId: null });
    const otherSession = await resolveProjectChatAccess({ userId: "u1", sessionId: "other", purpose: "send" });
    m.db.chatSession.findFirst.mockResolvedValue({ id: "s1", projectId: null, originProjectId: null });
    const otherUser = await resolveProjectChatAccess({ userId: "u2", sessionId: "s1", purpose: "send" });
    vi.clearAllMocks();

    await expect(prepareOrchestrator({ ...base, projectChatAccess: otherSession })).rejects.toBeInstanceOf(ProjectChatUnavailableError);
    await expect(prepareOrchestrator({ ...base, projectChatAccess: otherUser })).rejects.toBeInstanceOf(ProjectChatUnavailableError);
    expectNoWork();
  });

  it("refuses a gate result issued for reading rather than sending", async () => {
    m.db.chatSession.findFirst.mockResolvedValue({ id: "s1", projectId: null, originProjectId: null });
    const readResult = await resolveProjectChatAccess({ userId: "u1", sessionId: "s1", purpose: "read" });
    vi.clearAllMocks();
    await expect(prepareOrchestrator({ ...base, projectChatAccess: readResult })).rejects.toBeInstanceOf(ProjectChatUnavailableError);
    expectNoWork();
  });

  it("proceeds past the gate with a valid result for the same user and session", async () => {
    m.db.chatSession.findFirst.mockResolvedValue({ id: "s1", projectId: null, originProjectId: null });
    const ok = await resolveProjectChatAccess({ userId: "u1", sessionId: "s1", purpose: "send" });
    vi.clearAllMocks();
    m.resolveWorkspaceAccessForUser.mockResolvedValue({ workspaceId: null, workspaceRole: null, teamId: null });
    m.db.chatSession.findFirst.mockResolvedValue({ id: "s1", userId: "u1", summary: null });
    m.db.agentConfig.findFirst.mockResolvedValue({ id: "a1" });
    // Fails later on workspace authorization, which proves the gate itself let it through.
    await expect(prepareOrchestrator({ ...base, projectChatAccess: ok })).rejects.toThrow("Unauthorized");
    expect(m.resolveWorkspaceAccessForUser).toHaveBeenCalled();
    expect(m.db.message.create).not.toHaveBeenCalled();
  });
});
