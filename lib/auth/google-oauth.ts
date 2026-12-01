import crypto from "crypto";
import type { NextRequest } from "next/server";
import { ConfigError, serverSecret } from "@/lib/config/secrets";
import { NAME_PATTERN, UA_EMAIL_PATTERN } from "@/lib/validation";

/**
 * Google OAuth 2.0 + OpenID Connect (Authorization Code Flow with PKCE)
 * for verifying student @ua.edu.ph email addresses.
 *
 * Security properties:
 * - Authorization Code Flow + PKCE (S256) + CSRF `state` + OIDC `nonce`
 * - Transaction state stored in a short-lived, HMAC-signed HttpOnly cookie
 * - Google ID token RS256 signature verified against Google's JWKS
 * - Strictly enforces `email_verified === true` and `@ua.edu.ph` domain on the server
 * - Verified identity stored in an HMAC-signed HttpOnly cookie (`ba_student_google`)
 */

export const GOOGLE_TX_COOKIE = "ba_google_oauth_tx";
export const GOOGLE_STUDENT_COOKIE = "ba_student_google";

export const GOOGLE_TX_TTL_SECONDS = 10 * 60;
export const GOOGLE_STUDENT_TTL_SECONDS = 8 * 60 * 60;
export const ALLOWED_STUDENT_EMAIL_DOMAIN = "ua.edu.ph";

const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";

export interface GoogleStudentIdentity {
  sub: string;
  email: string;
  firstName: string;
  lastName: string;
}

interface GoogleStudentCookiePayload extends GoogleStudentIdentity {
  exp: number;
}

export interface GoogleOAuthTxPayload {
  state: string;
  nonce: string;
  codeVerifier: string;
  next: "/" | "/student/qr";
  exp: number;
}

type GoogleJwk = crypto.JsonWebKey & {
  kid?: string;
  kty?: string;
  use?: string;
  alg?: string;
};

interface JwksCache {
  keys: GoogleJwk[];
  expiresAt: number;
}

const g = globalThis as unknown as { __ba_google_jwks?: JwksCache };

export class GoogleOAuthError extends Error {
  constructor(
    public code: "config" | "state" | "domain" | "unverified" | "failed",
    message: string
  ) {
    super(message);
  }
}

function isPlaceholder(value: string | undefined): boolean {
  const v = value?.trim().toLowerCase() ?? "";
  return !v || v.startsWith("your-") || v.startsWith("replace-with-");
}

/** True when Google OAuth client credentials are configured with non-placeholder values. */
export function googleOAuthConfigured(): boolean {
  return !isPlaceholder(process.env.GOOGLE_CLIENT_ID) && !isPlaceholder(process.env.GOOGLE_CLIENT_SECRET);
}

function googleClientCredentials(): { clientId: string; clientSecret: string } {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret || isPlaceholder(clientId) || isPlaceholder(clientSecret)) {
    throw new GoogleOAuthError("config", "Google sign-in isn't configured on this server yet.");
  }
  return { clientId, clientSecret };
}

function signingSecret(): string {
  return serverSecret(
    ["GOOGLE_OAUTH_SESSION_SECRET", "ADMIN_SESSION_SECRET", "QR_HMAC_SECRET_KEY"],
    "ba-attendance-dev-google-secret",
    "Google sign-in"
  );
}

function sign(body: string): string {
  return crypto.createHmac("sha256", signingSecret()).update(body).digest("base64url");
}

export function timingSafeTextEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function sealPayload(payload: object): string {
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${body}.${sign(body)}`;
}

function unsealPayload<T extends { exp?: unknown }>(token: string | null | undefined, now = Date.now()): T | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [body, signature] = parts;
  if (!body || !signature) return null;

  let expected: Buffer;
  try {
    expected = Buffer.from(sign(body));
  } catch (error) {
    if (error instanceof ConfigError) return null;
    throw error;
  }
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as T;
    if (typeof parsed.exp !== "number" || parsed.exp * 1000 <= now) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function sanitizeNextPath(raw: string | null | undefined): "/" | "/student/qr" {
  return raw === "/student/qr" ? "/student/qr" : "/";
}

export function getRequestOrigin(request: NextRequest): string {
  const forwardedHost = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  const forwardedProto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  if (forwardedHost && /^[a-zA-Z0-9.-]+(?::\d+)?$/.test(forwardedHost)) {
    const isLocal = forwardedHost.startsWith("localhost") || forwardedHost.startsWith("127.0.0.1");
    const proto = forwardedProto === "http" || forwardedProto === "https" ? forwardedProto : isLocal ? "http" : "https";
    return `${proto}://${forwardedHost}`;
  }

  const origin = request.nextUrl.origin;
  if (origin && origin !== "null") return origin.replace(/\/+$/, "");

  const fallback = process.env.NEXT_PUBLIC_APP_URL?.trim();
  return (fallback || "http://localhost:3000").replace(/\/+$/, "");
}

export function getGoogleRedirectUri(request: NextRequest): string {
  const explicit = process.env.GOOGLE_REDIRECT_URI?.trim();
  if (explicit) return explicit;
  return `${getRequestOrigin(request)}/api/auth/google/callback`;
}

export function generateRandomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

export function pkceChallenge(codeVerifier: string): string {
  return crypto.createHash("sha256").update(codeVerifier).digest("base64url");
}

export function createOAuthTransaction(next: "/" | "/student/qr", now = Date.now()) {
  const state = generateRandomToken(32);
  const nonce = generateRandomToken(32);
  const codeVerifier = generateRandomToken(32);
  const payload: GoogleOAuthTxPayload = {
    state,
    nonce,
    codeVerifier,
    next,
    exp: Math.floor(now / 1000) + GOOGLE_TX_TTL_SECONDS,
  };
  return {
    state,
    nonce,
    codeVerifier,
    codeChallenge: pkceChallenge(codeVerifier),
    cookieValue: sealPayload(payload),
  };
}

export function verifyOAuthTransaction(cookieValue: string | null | undefined, now = Date.now()): GoogleOAuthTxPayload | null {
  const parsed = unsealPayload<GoogleOAuthTxPayload>(cookieValue, now);
  if (!parsed) return null;
  if (
    typeof parsed.state !== "string" ||
    typeof parsed.nonce !== "string" ||
    typeof parsed.codeVerifier !== "string" ||
    !parsed.state ||
    !parsed.nonce ||
    !parsed.codeVerifier
  ) {
    return null;
  }
  return {
    state: parsed.state,
    nonce: parsed.nonce,
    codeVerifier: parsed.codeVerifier,
    next: sanitizeNextPath(parsed.next),
    exp: parsed.exp,
  };
}

export function buildGoogleAuthorizationUrl(params: {
  redirectUri: string;
  state: string;
  nonce: string;
  codeChallenge: string;
}): string {
  const { clientId } = googleClientCredentials();
  const url = new URL(GOOGLE_AUTH_URL);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "openid email profile");
  url.searchParams.set("state", params.state);
  url.searchParams.set("nonce", params.nonce);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  // UI hint for Google account chooser; the server strictly verifies the domain on the ID token.
  url.searchParams.set("hd", ALLOWED_STUDENT_EMAIL_DOMAIN);
  url.searchParams.set("prompt", "select_account");
  return url.toString();
}

export function createGoogleStudentToken(identity: GoogleStudentIdentity, now = Date.now()): string {
  const payload: GoogleStudentCookiePayload = {
    ...identity,
    exp: Math.floor(now / 1000) + GOOGLE_STUDENT_TTL_SECONDS,
  };
  return sealPayload(payload);
}

export function verifyGoogleStudentToken(token: string | null | undefined, now = Date.now()): GoogleStudentIdentity | null {
  const parsed = unsealPayload<GoogleStudentCookiePayload>(token, now);
  if (!parsed) return null;
  if (typeof parsed.sub !== "string" || !parsed.sub || typeof parsed.email !== "string") return null;
  const email = parsed.email.trim().toLowerCase();
  if (!UA_EMAIL_PATTERN.test(email)) return null;
  return {
    sub: parsed.sub,
    email,
    firstName: typeof parsed.firstName === "string" ? parsed.firstName : "",
    lastName: typeof parsed.lastName === "string" ? parsed.lastName : "",
  };
}

export function getGoogleStudentSession(request: NextRequest): GoogleStudentIdentity | null {
  return verifyGoogleStudentToken(request.cookies.get(GOOGLE_STUDENT_COOKIE)?.value);
}

export const googleTxCookieOptions = {
  httpOnly: true,
  sameSite: "lax" as const,
  secure: process.env.NODE_ENV === "production",
  path: "/api/auth/google",
  maxAge: GOOGLE_TX_TTL_SECONDS,
};

export const googleStudentCookieOptions = {
  httpOnly: true,
  sameSite: "lax" as const,
  secure: process.env.NODE_ENV === "production",
  path: "/",
  maxAge: GOOGLE_STUDENT_TTL_SECONDS,
};

function sanitizeNamePart(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw.trim().replace(/\s+/g, " ").slice(0, 40).trim();
  return NAME_PATTERN.test(cleaned) ? cleaned : "";
}

function parseCacheMaxAge(cacheControl: string | null): number {
  const match = cacheControl?.match(/max-age=(\d+)/i);
  const seconds = match ? Number(match[1]) : 3600;
  if (!Number.isFinite(seconds)) return 3600;
  return Math.min(Math.max(seconds, 60), 86400);
}

async function fetchGoogleJwks(forceRefresh = false): Promise<GoogleJwk[]> {
  const now = Date.now();
  if (!forceRefresh && g.__ba_google_jwks && g.__ba_google_jwks.expiresAt > now) {
    return g.__ba_google_jwks.keys;
  }

  const res = await fetch(GOOGLE_JWKS_URL, {
    cache: "no-store",
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    throw new GoogleOAuthError("failed", "Couldn't reach Google to verify your sign-in.");
  }
  const body = (await res.json()) as { keys?: GoogleJwk[] };
  if (!Array.isArray(body.keys) || body.keys.length === 0) {
    throw new GoogleOAuthError("failed", "Google returned an invalid key set.");
  }
  const ttlMs = parseCacheMaxAge(res.headers.get("cache-control")) * 1000;
  g.__ba_google_jwks = { keys: body.keys, expiresAt: now + ttlMs };
  return body.keys;
}

async function findGoogleJwk(kid: string): Promise<GoogleJwk | null> {
  const keys = await fetchGoogleJwks(false);
  const match = keys.find((k) => k.kid === kid && k.kty === "RSA");
  if (match) return match;

  // Refresh once in case Google rotated signing keys.
  const refreshed = await fetchGoogleJwks(true);
  return refreshed.find((k) => k.kid === kid && k.kty === "RSA") ?? null;
}

interface GoogleIdTokenClaims {
  iss?: unknown;
  aud?: unknown;
  azp?: unknown;
  exp?: unknown;
  iat?: unknown;
  nonce?: unknown;
  sub?: unknown;
  email?: unknown;
  email_verified?: unknown;
  hd?: unknown;
  given_name?: unknown;
  family_name?: unknown;
}

function decodeBase64UrlJson<T>(segment: string): T | null {
  try {
    return JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as T;
  } catch {
    return null;
  }
}

export async function verifyGoogleIdToken(
  idToken: string,
  expectedNonce: string,
  now = Date.now()
): Promise<GoogleStudentIdentity> {
  const { clientId } = googleClientCredentials();

  const parts = idToken.split(".");
  if (parts.length !== 3) {
    throw new GoogleOAuthError("failed", "Google returned an invalid identity token.");
  }
  const [headerB64, payloadB64, signatureB64] = parts;
  const header = decodeBase64UrlJson<{ alg?: unknown; kid?: unknown }>(headerB64);
  if (!header || header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) {
    throw new GoogleOAuthError("failed", "Google identity token header is invalid.");
  }

  const jwk = await findGoogleJwk(header.kid);
  if (!jwk) {
    throw new GoogleOAuthError("failed", "Couldn't verify Google's signing key.");
  }

  const publicKey = crypto.createPublicKey({ key: jwk, format: "jwk" });
  const signatureOk = crypto.verify(
    "RSA-SHA256",
    Buffer.from(`${headerB64}.${payloadB64}`, "ascii"),
    publicKey,
    Buffer.from(signatureB64, "base64url")
  );
  if (!signatureOk) {
    throw new GoogleOAuthError("failed", "Google identity token signature failed verification.");
  }

  const claims = decodeBase64UrlJson<GoogleIdTokenClaims>(payloadB64);
  if (!claims) {
    throw new GoogleOAuthError("failed", "Google identity token payload is invalid.");
  }

  if (claims.iss !== "https://accounts.google.com" && claims.iss !== "accounts.google.com") {
    throw new GoogleOAuthError("failed", "Google identity token issuer is invalid.");
  }

  const audMatches =
    claims.aud === clientId || (Array.isArray(claims.aud) && claims.aud.includes(clientId) && claims.azp === clientId);
  if (!audMatches) {
    throw new GoogleOAuthError("failed", "Google identity token audience does not match this app.");
  }

  const nowSec = Math.floor(now / 1000);
  if (typeof claims.exp !== "number" || claims.exp <= nowSec) {
    throw new GoogleOAuthError("state", "Your Google sign-in token expired. Try signing in again.");
  }

  if (typeof claims.nonce !== "string" || !timingSafeTextEqual(claims.nonce, expectedNonce)) {
    throw new GoogleOAuthError("state", "Your sign-in session couldn't be verified. Try signing in again.");
  }

  if (typeof claims.sub !== "string" || !claims.sub) {
    throw new GoogleOAuthError("failed", "Google account ID is missing.");
  }

  if (claims.email_verified !== true) {
    throw new GoogleOAuthError("unverified", "Your Google email isn't verified. Use a verified @ua.edu.ph Google account.");
  }

  if (typeof claims.email !== "string") {
    throw new GoogleOAuthError("domain", "Google didn't return an email address.");
  }

  const email = claims.email.trim().toLowerCase();
  if (!UA_EMAIL_PATTERN.test(email)) {
    throw new GoogleOAuthError("domain", "Only @ua.edu.ph Google accounts are allowed.");
  }

  if (claims.hd !== undefined && (typeof claims.hd !== "string" || claims.hd.trim().toLowerCase() !== ALLOWED_STUDENT_EMAIL_DOMAIN)) {
    throw new GoogleOAuthError("domain", "Only @ua.edu.ph Google Workspace accounts are allowed.");
  }

  return {
    sub: claims.sub,
    email,
    firstName: sanitizeNamePart(claims.given_name),
    lastName: sanitizeNamePart(claims.family_name),
  };
}

export async function exchangeGoogleCode(params: {
  code: string;
  codeVerifier: string;
  redirectUri: string;
  expectedNonce: string;
}): Promise<GoogleStudentIdentity> {
  const { clientId, clientSecret } = googleClientCredentials();

  const body = new URLSearchParams({
    code: params.code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: params.redirectUri,
    grant_type: "authorization_code",
    code_verifier: params.codeVerifier,
  });

  const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    cache: "no-store",
    signal: AbortSignal.timeout(10000),
  });

  const tokenJson = (await tokenRes.json().catch(() => ({}))) as { id_token?: unknown; error?: unknown };
  if (!tokenRes.ok || typeof tokenJson.id_token !== "string") {
    throw new GoogleOAuthError("failed", "Couldn't complete Google sign-in. Try again.");
  }

  return verifyGoogleIdToken(tokenJson.id_token, params.expectedNonce);
}

export { OAUTH_ERROR_MESSAGES } from "@/lib/auth/oauth-errors";

export function clearGoogleJwksCacheForTests(): void {
  g.__ba_google_jwks = undefined;
}
