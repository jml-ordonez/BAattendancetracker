import { NextResponse, type NextRequest } from "next/server";
import { getGoogleStudentSession, googleOAuthConfigured } from "@/lib/auth/google-oauth";

export async function GET(request: NextRequest) {
  const session = getGoogleStudentSession(request);
  return NextResponse.json(
    {
      configured: googleOAuthConfigured(),
      googleUser: session
        ? {
            email: session.email,
            firstName: session.firstName,
            lastName: session.lastName,
          }
        : null,
    },
    {
      headers: { "Cache-Control": "no-store, no-cache, must-revalidate" },
    }
  );
}
