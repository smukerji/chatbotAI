import { getServerSession } from "next-auth";
import clientPromise from "@/db";
import { authOptions } from "@/app/api/auth/[...nextauth]/route";

/** The logged-in user's id if they own this chatbot, otherwise null. */
export async function ownerOf(chatbotId: string | null | undefined): Promise<string | null> {
  const session: any = await getServerSession(authOptions);
  const uid = session?.user?.id ? String(session.user.id) : null;
  if (!uid || !chatbotId) return null;
  const db = (await clientPromise).db();
  const bot = await db.collection("chatbot-settings").findOne({ chatbotId }, { projection: { userId: 1 } });
  return bot && String(bot.userId) === uid ? uid : null;
}
