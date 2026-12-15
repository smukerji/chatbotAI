import { cookies } from "next/headers";
import { ObjectId } from "mongodb";
import { getServerSession } from "next-auth/next";
import clientPromise from "@/db";
import { authOptions } from "@/app/api/auth/[...nextauth]/route";
import { auth } from "./auth";

/**
 * The id of the user making this request, taken only from server-verified
 * credentials — never from the request body, query string or headers.
 *
 * Mirrors apiHandler: users with the custom `authorization` cookie are checked
 * with the JWT; everyone else with their next-auth session.
 */
export async function currentUserId(): Promise<string | null> {
  if (cookies().get("authorization")?.value) {
    try {
      return String(auth.verifyToken());
    } catch {
      return null;
    }
  }
  const session: any = await getServerSession(authOptions);
  return session?.user?.id ? String(session.user.id) : null;
}

/** Same as currentUserId, but throws (handled by apiHandler) when nobody is logged in. */
export async function requireUserId(): Promise<string> {
  const uid = await currentUserId();
  if (!uid || !ObjectId.isValid(uid)) throw "Please log in to continue";
  return uid;
}

/** True only if the logged-in user owns this chatbot. */
export async function ownsChatbot(chatbotId: string | null | undefined): Promise<boolean> {
  if (!chatbotId) return false;
  const uid = await currentUserId();
  if (!uid) return false;
  const db = (await clientPromise!).db();
  const bot = await db
    .collection("chatbot-settings")
    .findOne({ chatbotId: String(chatbotId) }, { projection: { userId: 1 } });
  return !!bot && String(bot.userId) === uid;
}
