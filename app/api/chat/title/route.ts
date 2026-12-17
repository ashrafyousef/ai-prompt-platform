import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { authErrorStatus, requireUserIdWithWorkspace } from "@/lib/auth";
import {
  PROJECT_CHAT_UNAVAILABLE_CODE,
  PROJECT_CHAT_UNAVAILABLE_MESSAGE,
  ProjectChatUnavailableError,
  resolveProjectChatAccess,
} from "@/lib/projectChatGate";

const schema = z.object({
  sessionId: z.string().min(1),
  title: z.string().trim().min(1).max(120),
});

export async function PATCH(req: NextRequest) {
  try {
    const { userId } = await requireUserIdWithWorkspace();
    const body = schema.parse(await req.json());

    // The gate verifies ownership and project authority; missing, foreign and denied sessions
    // all produce the same generic 404 below.
    await resolveProjectChatAccess({ userId, sessionId: body.sessionId, purpose: "read" });

    const updated = await db.chatSession.update({
      where: { id: body.sessionId },
      data: { title: body.title.trim() },
    });

    return NextResponse.json({ session: updated });
  } catch (error) {
    if (error instanceof ProjectChatUnavailableError) {
      return NextResponse.json(
        { error: PROJECT_CHAT_UNAVAILABLE_MESSAGE, code: PROJECT_CHAT_UNAVAILABLE_CODE },
        { status: 404 }
      );
    }
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to update title." },
      { status: authErrorStatus(error, 400) }
    );
  }
}
