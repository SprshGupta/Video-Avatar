"use client";

// Lightweight auth client. The JWT is stored in localStorage and sent as a
// Bearer token. All functions are safe to call only in the browser.

import { API_BASE_URL } from "../components/constants";

const TOKEN_KEY = "snapkyc_token";

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  role?: string; // "user" | "admin"
}

export function getToken(): string | null {
  if (typeof window === "undefined") return null;
  return window.localStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string): void {
  if (typeof window !== "undefined") window.localStorage.setItem(TOKEN_KEY, token);
}

export function clearToken(): void {
  if (typeof window !== "undefined") window.localStorage.removeItem(TOKEN_KEY);
}

export function isLoggedIn(): boolean {
  return getToken() !== null;
}

/** Authorization header for the current token (empty object if none). */
export function authHeader(): Record<string, string> {
  const t = getToken();
  return t ? { Authorization: `Bearer ${t}` } : {};
}

interface AuthResult {
  ok: boolean;
  error?: string;
  user?: AuthUser;
}

async function post(path: string, body: unknown): Promise<AuthResult> {
  try {
    const res = await fetch(`${API_BASE_URL}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { ok: false, error: data?.detail ?? `Request failed (${res.status})` };
    }
    if (data.token) setToken(data.token);
    return { ok: true, user: data.user };
  } catch {
    return { ok: false, error: "Could not reach the server." };
  }
}

export function signup(name: string, email: string, password: string) {
  return post("/api/auth/signup", { name, email, password });
}

export function login(email: string, password: string) {
  return post("/api/auth/login", { email, password });
}

export function logout(): void {
  clearToken();
}

/** Returns the current user, or null if not authenticated / token invalid. */
export async function getMe(): Promise<AuthUser | null> {
  const t = getToken();
  if (!t) return null;
  try {
    const res = await fetch(`${API_BASE_URL}/api/auth/me`, {
      headers: { Authorization: `Bearer ${t}` },
    });
    if (!res.ok) {
      if (res.status === 401) clearToken();
      return null;
    }
    return (await res.json()) as AuthUser;
  } catch {
    return null;
  }
}

export interface SessionSummary {
  session_id: string;
  state: string;
  status: string;
  user_name: string;
  transaction_id: string | null;
  documents_captured: string[];
  resumable: boolean;
  created_at: string;
  updated_at: string;
}

export async function getMySessions(): Promise<SessionSummary[]> {
  const t = getToken();
  if (!t) return [];
  try {
    const res = await fetch(`${API_BASE_URL}/api/auth/me/sessions`, {
      headers: { Authorization: `Bearer ${t}` },
    });
    if (!res.ok) return [];
    return (await res.json()) as SessionSummary[];
  } catch {
    return [];
  }
}
