import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { authErrorStatus, requireUserIdWithWorkspace } from "@/lib/auth";
import { serializeChatHistoryMessage } from "@/lib/chatHistoryMessages";
import { selectVisibleChatMessages } from "@/lib/chatVisibleMessages";
import {
  PROJECT_CHAT_UNAVAILABLE_CODE,
  PROJECT_CHAT_UNAVAILABLE_MESSAGE,
  ProjectChatUnavailableError,
  filterSessionsForProjectAccess,
  resolveProjectChatAccess,
} from "@/lib/projectChatGate";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const { userId } = await requireUserIdWithWorkspace();
    const sessionId = req.nextUrl.searchParams.get("sessionId");
    const search = req.nextUrl.searchParams.get("search")?.trim();

    if (!sessionId) {
      const sessions = await db.chatSession.findMany({
        where: search
          ? {
              userId,
              OR: [
                { title: { contains: search, mode: "insensitive" } },
                {
                  messages: {
                    some: {
                      content: { contains: search, mode: "insensitive" },
                    },
                  },
                },
              ],
            }
          : { userId },
        orderBy: { updatedAt: "desc" },
        take: 100,
      });
      // Project and detached chats are listed only while currently readable with pilot authority.
      return NextResponse.json({
        sessions: await filterSessionsForProjectAccess(userId, sessions),
      });
    }

    // Verify ownership and current project authority before any message query.
    await resolveProjectChatAccess({ userId, sessionId, purpose: "read" });

    const messages = await db.message.findMany({
      where: { sessionId, userId },
      orderBy: { createdAt: "asc" },
      include: {
        agentConfig: { select: { id: true, name: true } },
      },
    });
    return NextResponse.json({
      messages: selectVisibleChatMessages(messages).map(serializeChatHistoryMessage),
    });
  } catch (error) {
    if (error instanceof ProjectChatUnavailableError) {
      return NextResponse.json(
        { error: PROJECT_CHAT_UNAVAILABLE_MESSAGE, code: PROJECT_CHAT_UNAVAILABLE_CODE },
        { status: 404 }
      );
    }
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to get history." },
      { status: authErrorStatus(error, 500) }
    );
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const { userId } = await requireUserIdWithWorkspace();
    const sessionId = req.nextUrl.searchParams.get("sessionId");
    if (!sessionId) {
      return NextResponse.json({ error: "sessionId is required." }, { status: 400 });
    }

    const session = await db.chatSession.findFirst({
      where: { id: sessionId, userId },
      select: { id: true },
    });
    if (!session) {
      return NextResponse.json({ error: "Session not found." }, { status: 404 });
    }

    await db.chatSession.delete({ where: { id: sessionId } });
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to delete session." },
      { status: authErrorStatus(error, 500) }
    );
  }
}
