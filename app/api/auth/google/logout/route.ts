import { NextResponse } from "next/server";
import { GOOGLE_STUDENT_COOKIE, googleStudentCookieOptions } from "@/lib/auth/google-oauth";

export async function POST() {
  const response = NextResponse.json(
    { ok: true },
    {
      headers: { "Cache-Control": "no-store, no-cache, must-revalidate" },
    }
  );
  response.cookies.set(GOOGLE_STUDENT_COOKIE, "", { ...googleStudentCookieOptions, maxAge: 0 });
  return response;
}
