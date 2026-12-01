import { NextResponse, type NextRequest } from "next/server";
import { ConfigError } from "@/lib/config/secrets";
import {
  createGoogleStudentToken,
  exchangeGoogleCode,
  getGoogleRedirectUri,
  getRequestOrigin,
  GOOGLE_STUDENT_COOKIE,
  GOOGLE_TX_COOKIE,
  googleOAuthConfigured,
  GoogleOAuthError,
  googleStudentCookieOptions,
  googleTxCookieOptions,
  timingSafeTextEqual,
  verifyOAuthTransaction,
} from "@/lib/auth/google-oauth";

function redirectBack(origin: string, nextPath: "/" | "/student/qr", oauthError?: string) {
  const url = new URL(nextPath, origin);
  url.searchParams.set("auth", "student");
  if (oauthError) url.searchParams.set("oauth_error", oauthError);
  const response = NextResponse.redirect(url, {
    headers: { "Cache-Control": "no-store, no-cache, must-revalidate" },
  });
  // Transaction cookies are strictly single-use.
  response.cookies.set(GOOGLE_TX_COOKIE, "", { ...googleTxCookieOptions, maxAge: 0 });
  return response;
}

export async function GET(request: NextRequest) {
  const origin = getRequestOrigin(request);
  const tx = verifyOAuthTransaction(request.cookies.get(GOOGLE_TX_COOKIE)?.value);
  const nextPath = tx?.next ?? "/";

  if (!googleOAuthConfigured()) {
    return redirectBack(origin, nextPath, "config");
  }

  const googleError = request.nextUrl.searchParams.get("error");
  if (googleError) {
    return redirectBack(origin, nextPath, googleError === "access_denied" ? "cancelled" : "failed");
  }

  const code = request.nextUrl.searchParams.get("code");
  const state = request.nextUrl.searchParams.get("state");
  if (!tx || !code || !state || !timingSafeTextEqual(state, tx.state)) {
    return redirectBack(origin, nextPath, "state");
  }

  try {
    const identity = await exchangeGoogleCode({
      code,
      codeVerifier: tx.codeVerifier,
      redirectUri: getGoogleRedirectUri(request),
      expectedNonce: tx.nonce,
    });

    const sessionToken = createGoogleStudentToken(identity);
    const response = redirectBack(origin, nextPath);
    response.cookies.set(GOOGLE_STUDENT_COOKIE, sessionToken, googleStudentCookieOptions);
    return response;
  } catch (error) {
    if (error instanceof ConfigError) {
      return redirectBack(origin, nextPath, "config");
    }
    if (error instanceof GoogleOAuthError) {
      return redirectBack(origin, nextPath, error.code);
    }
    console.error("[google-oauth] unexpected callback error:", error);
    return redirectBack(origin, nextPath, "failed");
  }
}
