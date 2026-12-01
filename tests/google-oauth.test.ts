import crypto from "crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  clearGoogleJwksCacheForTests,
  createGoogleStudentToken,
  createOAuthTransaction,
  GOOGLE_STUDENT_COOKIE,
  GOOGLE_TX_COOKIE,
  GoogleOAuthError,
  pkceChallenge,
  verifyGoogleIdToken,
  verifyGoogleStudentToken,
} from "../lib/auth/google-oauth";
import { GET as startGoogleOAuth } from "../app/api/auth/google/start/route";
import { GET as callbackGoogleOAuth } from "../app/api/auth/google/callback/route";
import { GET as getGoogleSession } from "../app/api/auth/google/session/route";
import { POST as logoutGoogle } from "../app/api/auth/google/logout/route";

const CLIENT_ID = "test-google-client-id.apps.googleusercontent.com";
const CLIENT_SECRET = "test-google-client-secret";
const KID = "test-key-1";

function makeKeyPair() {
  return crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
}

function signIdToken(
  privateKey: crypto.KeyObject,
  claims: Record<string, unknown>,
  headerOverride: Record<string, unknown> = {}
): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: KID, ...headerOverride })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const sig = crypto.sign("RSA-SHA256", Buffer.from(`${header}.${payload}`, "ascii"), privateKey).toString("base64url");
  return `${header}.${payload}.${sig}`;
}

function validClaims(nonce: string, overrides: Record<string, unknown> = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    iss: "https://accounts.google.com",
    aud: CLIENT_ID,
    sub: "google-user-123",
    email: "Maria.Santos@ua.edu.ph",
    email_verified: true,
    hd: "ua.edu.ph",
    given_name: "Maria",
    family_name: "Santos",
    nonce,
    iat: nowSec - 10,
    exp: nowSec + 3600,
    ...overrides,
  };
}

describe("Google OAuth 2.0 / OIDC", () => {
  const keyPair = makeKeyPair();
  const publicJwk = { ...(keyPair.publicKey.export({ format: "jwk" }) as crypto.JsonWebKey), kid: KID, use: "sig", alg: "RS256" };

  beforeEach(() => {
    clearGoogleJwksCacheForTests();
    vi.stubEnv("GOOGLE_CLIENT_ID", CLIENT_ID);
    vi.stubEnv("GOOGLE_CLIENT_SECRET", CLIENT_SECRET);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("redirects /api/auth/google/start with PKCE S256, state, nonce, hd=ua.edu.ph, and sets an HttpOnly tx cookie", async () => {
    const res = await startGoogleOAuth(new NextRequest("http://localhost:3000/api/auth/google/start?next=/student/qr"));
    expect(res.status).toBe(307);

    const location = new URL(res.headers.get("location")!);
    expect(location.origin).toBe("https://accounts.google.com");
    expect(location.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(location.searchParams.get("redirect_uri")).toBe("http://localhost:3000/api/auth/google/callback");
    expect(location.searchParams.get("response_type")).toBe("code");
    expect(location.searchParams.get("scope")).toBe("openid email profile");
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    expect(location.searchParams.get("hd")).toBe("ua.edu.ph");
    expect(location.searchParams.get("prompt")).toBe("select_account");
    expect(location.searchParams.get("state")).toBeTruthy();
    expect(location.searchParams.get("nonce")).toBeTruthy();
    expect(location.searchParams.get("code_challenge")).toBeTruthy();

    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toMatch(new RegExp(`${GOOGLE_TX_COOKIE}=.+HttpOnly`, "i"));
  });

  it("prevents open redirects by sanitizing the next parameter", async () => {
    const res = await startGoogleOAuth(new NextRequest("http://localhost:3000/api/auth/google/start?next=https://evil.example"));
    const txCookie = res.cookies.get(GOOGLE_TX_COOKIE)?.value;
    expect(txCookie).toBeTruthy();

    // Missing state / wrong state redirects back to "/" safely, never evil.example.
    const cb = await callbackGoogleOAuth(
      new NextRequest("http://localhost:3000/api/auth/google/callback?error=access_denied", {
        headers: { cookie: `${GOOGLE_TX_COOKIE}=${txCookie}` },
      })
    );
    const redirect = new URL(cb.headers.get("location")!);
    expect(redirect.origin).toBe("http://localhost:3000");
    expect(redirect.pathname).toBe("/");
    expect(redirect.searchParams.get("oauth_error")).toBe("cancelled");
  });

  it("verifies valid RS256 Google ID tokens for @ua.edu.ph and normalizes email", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200, headers: { "cache-control": "max-age=3600" } }))
    );

    const token = signIdToken(keyPair.privateKey, validClaims("nonce-abc"));
    const identity = await verifyGoogleIdToken(token, "nonce-abc");
    expect(identity).toEqual({
      sub: "google-user-123",
      email: "maria.santos@ua.edu.ph",
      firstName: "Maria",
      lastName: "Santos",
    });
  });

  it("rejects non-@ua.edu.ph emails, unverified emails, mismatched nonces, and expired tokens", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 }))
    );

    await expect(
      verifyGoogleIdToken(signIdToken(keyPair.privateKey, validClaims("n1", { email: "maria@gmail.com", hd: undefined })), "n1")
    ).rejects.toMatchObject({ code: "domain" } satisfies Partial<GoogleOAuthError>);

    await expect(
      verifyGoogleIdToken(signIdToken(keyPair.privateKey, validClaims("n1", { hd: "other.edu.ph" })), "n1")
    ).rejects.toMatchObject({ code: "domain" });

    await expect(
      verifyGoogleIdToken(signIdToken(keyPair.privateKey, validClaims("n1", { email_verified: false })), "n1")
    ).rejects.toMatchObject({ code: "unverified" });

    await expect(
      verifyGoogleIdToken(signIdToken(keyPair.privateKey, validClaims("wrong-nonce")), "n1")
    ).rejects.toMatchObject({ code: "state" });

    await expect(
      verifyGoogleIdToken(
        signIdToken(keyPair.privateKey, validClaims("n1", { exp: Math.floor(Date.now() / 1000) - 30 })),
        "n1"
      )
    ).rejects.toMatchObject({ code: "state" });
  });

  it("completes callback code exchange with PKCE, sets HttpOnly student Google cookie, and clears tx cookie", async () => {
    const tx = createOAuthTransaction("/student/qr");
    const idToken = signIdToken(keyPair.privateKey, validClaims(tx.nonce));

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        const params = new URLSearchParams(String(init?.body ?? ""));
        expect(params.get("code")).toBe("auth-code-xyz");
        expect(params.get("code_verifier")).toBe(tx.codeVerifier);
        expect(pkceChallenge(params.get("code_verifier")!)).toBe(tx.codeChallenge);
        return new Response(JSON.stringify({ id_token: idToken }), { status: 200 });
      }
      if (url === "https://www.googleapis.com/oauth2/v3/certs") {
        return new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await callbackGoogleOAuth(
      new NextRequest(`http://localhost:3000/api/auth/google/callback?code=auth-code-xyz&state=${tx.state}`, {
        headers: { cookie: `${GOOGLE_TX_COOKIE}=${tx.cookieValue}` },
      })
    );
    expect(res.status).toBe(307);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.pathname).toBe("/student/qr");
    expect(loc.searchParams.get("auth")).toBe("student");
    expect(loc.searchParams.get("oauth_error")).toBeNull();

    const studentCookie = res.cookies.get(GOOGLE_STUDENT_COOKIE)?.value;
    expect(studentCookie).toBeTruthy();
    expect(verifyGoogleStudentToken(studentCookie)).toEqual({
      sub: "google-user-123",
      email: "maria.santos@ua.edu.ph",
      firstName: "Maria",
      lastName: "Santos",
    });

    const clearedTx = res.cookies.get(GOOGLE_TX_COOKIE);
    expect(clearedTx?.value).toBe("");
  });

  it("rejects callback when Google returns a non-@ua.edu.ph account without setting the student cookie", async () => {
    const tx = createOAuthTransaction("/");
    const idToken = signIdToken(keyPair.privateKey, validClaims(tx.nonce, { email: "personal@gmail.com", hd: undefined }));

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "https://oauth2.googleapis.com/token") {
          return new Response(JSON.stringify({ id_token: idToken }), { status: 200 });
        }
        return new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 });
      })
    );

    const res = await callbackGoogleOAuth(
      new NextRequest(`http://localhost:3000/api/auth/google/callback?code=code-1&state=${tx.state}`, {
        headers: { cookie: `${GOOGLE_TX_COOKIE}=${tx.cookieValue}` },
      })
    );
    const loc = new URL(res.headers.get("location")!);
    expect(loc.searchParams.get("auth")).toBe("student");
    expect(loc.searchParams.get("oauth_error")).toBe("domain");
    expect(res.cookies.get(GOOGLE_STUDENT_COOKIE)).toBeUndefined();
  });

  it("returns verified user from /api/auth/google/session and clears cookie on /api/auth/google/logout", async () => {
    const token = createGoogleStudentToken({
      sub: "sub-1",
      email: "juan@ua.edu.ph",
      firstName: "Juan",
      lastName: "Dela Cruz",
    });

    const sessionRes = await getGoogleSession(
      new NextRequest("http://localhost:3000/api/auth/google/session", {
        headers: { cookie: `${GOOGLE_STUDENT_COOKIE}=${token}` },
      })
    );
    expect(sessionRes.status).toBe(200);
    expect(await sessionRes.json()).toEqual({
      configured: true,
      googleUser: { email: "juan@ua.edu.ph", firstName: "Juan", lastName: "Dela Cruz" },
    });

    const logoutRes = await logoutGoogle();
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.cookies.get(GOOGLE_STUDENT_COOKIE)?.value).toBe("");
  });
});
