"use client";

/**
 * Dang nhap Cognito Hosted UI bang authorization code + PKCE.
 *
 * Luong:
 *   1. login()  -> luu verifier + state vao sessionStorage, redirect sang Cognito.
 *   2. Cognito  -> nguoi dung dang nhap, quay lai /auth/callback/?code=...
 *   3. completeLogin(code, state) -> doi code lay id_token tai /oauth2/token.
 *
 * Khong co client secret vi day la SPA. PKCE thay cho secret.
 */

import { config, logoutUri, redirectUri } from "./config";

const TOKENS_KEY = "notecollab.tokens";
const PKCE_KEY = "notecollab.pkce";
const STATE_KEY = "notecollab.state";

export type Tokens = {
  idToken: string;
  accessToken: string;
  refreshToken?: string;
  /** epoch ms */
  expiresAt: number;
};

type TokenResponse = {
  id_token: string;
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  token_type: string;
};

export type Claims = {
  sub: string;
  email?: string;
  name?: string;
};

function base64UrlFromBytes(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function randomString(byteLength = 48): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64UrlFromBytes(bytes);
}

async function codeChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier)
  );
  return base64UrlFromBytes(new Uint8Array(digest));
}

function saveTokens(response: TokenResponse): Tokens {
  const tokens: Tokens = {
    idToken: response.id_token,
    accessToken: response.access_token,
    refreshToken: response.refresh_token,
    expiresAt: Date.now() + response.expires_in * 1000,
  };
  sessionStorage.setItem(TOKENS_KEY, JSON.stringify(tokens));
  return tokens;
}

export function getTokens(): Tokens | null {
  if (typeof window === "undefined") return null;
  const raw = sessionStorage.getItem(TOKENS_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Tokens;
  } catch {
    return null;
  }
}

export function clearTokens(): void {
  sessionStorage.removeItem(TOKENS_KEY);
}

export async function login(): Promise<void> {
  const verifier = randomString(48);
  const state = randomString(16);

  sessionStorage.setItem(PKCE_KEY, verifier);
  sessionStorage.setItem(STATE_KEY, state);

  const params = new URLSearchParams({
    client_id: config.clientId,
    response_type: "code",
    scope: config.scopes,
    redirect_uri: redirectUri(),
    state,
    code_challenge: await codeChallenge(verifier),
    code_challenge_method: "S256",
  });

  window.location.assign(
    `${config.cognitoDomain}/oauth2/authorize?${params.toString()}`
  );
}

export async function completeLogin(
  code: string,
  state: string
): Promise<Tokens> {
  const expectedState = sessionStorage.getItem(STATE_KEY);
  const verifier = sessionStorage.getItem(PKCE_KEY);

  sessionStorage.removeItem(STATE_KEY);
  sessionStorage.removeItem(PKCE_KEY);

  if (!expectedState || !verifier) {
    throw new Error("Phiên đăng nhập đã hết hạn. Vui lòng thử lại.");
  }
  if (state !== expectedState) {
    throw new Error("State không khớp — có thể là tấn công CSRF. Đã huỷ.");
  }

  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: config.clientId,
    code,
    redirect_uri: redirectUri(),
    code_verifier: verifier,
  });

  const res = await fetch(`${config.cognitoDomain}/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });

  if (!res.ok) {
    throw new Error(`Đổi mã thất bại (HTTP ${res.status}).`);
  }

  return saveTokens((await res.json()) as TokenResponse);
}

async function refresh(tokens: Tokens): Promise<Tokens | null> {
  if (!tokens.refreshToken) return null;

  const body = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: config.clientId,
    refresh_token: tokens.refreshToken,
  });

  const res = await fetch(`${config.cognitoDomain}/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });

  if (!res.ok) {
    clearTokens();
    return null;
  }

  const data = (await res.json()) as TokenResponse;
  // Cognito khong tra refresh_token moi -> giu cai cu.
  if (!data.refresh_token) data.refresh_token = tokens.refreshToken;
  return saveTokens(data);
}

/** Tra ve id_token con han; tu refresh neu sap het. */
export async function getIdToken(): Promise<string | null> {
  const tokens = getTokens();
  if (!tokens) return null;
  if (tokens.expiresAt > Date.now() + 60_000) return tokens.idToken;

  const refreshed = await refresh(tokens);
  return refreshed?.idToken ?? null;
}

export function logout(): void {
  clearTokens();
  const params = new URLSearchParams({
    client_id: config.clientId,
    logout_uri: logoutUri(),
  });
  window.location.assign(`${config.cognitoDomain}/logout?${params.toString()}`);
}

export function decodeClaims(idToken: string): Claims | null {
  try {
    const payload = idToken.split(".")[1];
    const base64 = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const bytes = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes)) as Claims;
  } catch {
    return null;
  }
}
