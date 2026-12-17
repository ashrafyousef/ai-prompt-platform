import { notFound } from "next/navigation";
import ReactMarkdown from "react-markdown";
import { db } from "@/lib/db";
import { isProjectConversation } from "@/lib/projectChatGate";

type Props = {
  params: { id: string };
  searchParams: { token?: string };
};

export default async function SharePage({ params, searchParams }: Props) {
  const token = searchParams.token;
  if (!token) notFound();

  // Look up the share and the session's project references WITHOUT selecting any messages.
  const share = await db.sharedChat.findFirst({
    where: {
      id: params.id,
      token,
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
    },
    select: {
      id: true,
      session: {
        select: { id: true, title: true, projectId: true, originProjectId: true },
      },
    },
  });

  if (!share) notFound();
  // Links to project (linked or detached) conversations are refused before any message is read.
  if (isProjectConversation(share.session)) notFound();

  const messages = await db.message.findMany({
    where: { sessionId: share.session.id },
    orderBy: { createdAt: "asc" },
  });

  return (
    <main className="mx-auto min-h-screen w-full max-w-4xl px-6 py-8">
      <h1 className="text-2xl font-semibold text-zinc-900">{share.session.title}</h1>
      <p className="mt-1 text-xs text-zinc-500">Read-only shared conversation</p>
      <div className="mt-6 space-y-4">
        {messages.map((message) => (
          <article
            key={message.id}
            className={`rounded-xl border p-4 ${
              message.role === "user" ? "border-violet-200 bg-violet-50" : "border-zinc-200 bg-white"
            }`}
          >
            <p className="mb-2 text-[11px] uppercase tracking-wide text-zinc-500">{message.role}</p>
            <ReactMarkdown>{message.content}</ReactMarkdown>
          </article>
        ))}
      </div>
    </main>
  );
}
