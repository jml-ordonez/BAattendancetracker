import { NextResponse, type NextRequest } from "next/server";
import { ConfigError } from "@/lib/config/secrets";
import {
  buildGoogleAuthorizationUrl,
  createOAuthTransaction,
  getGoogleRedirectUri,
  getRequestOrigin,
  GOOGLE_TX_COOKIE,
  googleOAuthConfigured,
  GoogleOAuthError,
  googleTxCookieOptions,
  sanitizeNextPath,
} from "@/lib/auth/google-oauth";

function errorRedirect(origin: string, nextPath: "/" | "/student/qr", code: string) {
  const url = new URL(nextPath, origin);
  url.searchParams.set("auth", "student");
  url.searchParams.set("oauth_error", code);
  return NextResponse.redirect(url, {
    headers: { "Cache-Control": "no-store, no-cache, must-revalidate" },
  });
}

export async function GET(request: NextRequest) {
  const origin = getRequestOrigin(request);
  const nextPath = sanitizeNextPath(request.nextUrl.searchParams.get("next"));

  if (!googleOAuthConfigured()) {
    return errorRedirect(origin, nextPath, "config");
  }

  try {
    const tx = createOAuthTransaction(nextPath);
    const redirectUri = getGoogleRedirectUri(request);
    const authUrl = buildGoogleAuthorizationUrl({
      redirectUri,
      state: tx.state,
      nonce: tx.nonce,
      codeChallenge: tx.codeChallenge,
    });

    const response = NextResponse.redirect(authUrl, {
      headers: { "Cache-Control": "no-store, no-cache, must-revalidate" },
    });
    response.cookies.set(GOOGLE_TX_COOKIE, tx.cookieValue, googleTxCookieOptions);
    return response;
  } catch (error) {
    if (error instanceof ConfigError || (error instanceof GoogleOAuthError && error.code === "config")) {
      return errorRedirect(origin, nextPath, "config");
    }
    return errorRedirect(origin, nextPath, "failed");
  }
}
