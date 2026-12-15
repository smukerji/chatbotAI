import { getServerSession } from "next-auth";
import { authOptions } from "@/app/api/auth/[...nextauth]/route";

/** The signed-in user's id, or null. Voice onboarding calls the model, so it needs a login. */
export async function signedInUser(): Promise<string | null> {
  const session: any = await getServerSession(authOptions);
  return session?.user?.id ? String(session.user.id) : null;
}
