/** Human-readable messages for `?oauth_error=` query parameters returned from `/api/auth/google/callback`. */
export const OAUTH_ERROR_MESSAGES: Record<string, string> = {
  domain: "Only @ua.edu.ph Google accounts are allowed. Sign in with your university email.",
  unverified: "Your Google email isn't verified. Use a verified @ua.edu.ph Google account.",
  cancelled: "Google sign-in was cancelled. Sign in with your @ua.edu.ph account to continue.",
  config: "Google sign-in isn't configured on the server yet. Tell the department.",
  state: "Your sign-in session expired or couldn't be verified. Try signing in with Google again.",
  failed: "Couldn't complete Google sign-in. Please try again.",
};

export function getOAuthErrorMessage(code: string | null | undefined): string | null {
  if (!code) return null;
  return OAUTH_ERROR_MESSAGES[code] ?? OAUTH_ERROR_MESSAGES.failed;
}
