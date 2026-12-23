import { createHmac, scryptSync, timingSafeEqual } from "node:crypto";
import { cache } from "react";
import { cookies, headers } from "next/headers";
import { NextResponse, type NextRequest } from "next/server";
import { isAllowlisted, isOwner, type SessionUser } from "./owner";

// Local single-owner auth (replaces Neon Auth). The panel is Tailscale-only;
// the owner signs in with the allowlisted email + FACTORY_OWNER_PASSWORD_HASH
// (scrypt "salt:hash" hex). Session is a signed httpOnly cookie.
const COOKIE = "marshal-factory-session";
const MAX_AGE = 30 * 24 * 3600;
const secret = () => process.env.FACTORY_SESSION_SECRET ?? process.env.NEON_AUTH_COOKIE_SECRET ?? "";

function sign(payload: string) {
  return createHmac("sha256", secret()).update(payload).digest("base64url");
}

function sessionToken(email: string) {
  const payload = Buffer.from(JSON.stringify({ email, exp: Date.now() + MAX_AGE * 1000 })).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

function readToken(token: string | undefined): SessionUser | null {
  if (!token || !secret()) return null;
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return null;
  const expected = Buffer.from(sign(payload));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const { email, exp } = JSON.parse(Buffer.from(payload, "base64url").toString()) as { email: string; exp: number };
    if (exp < Date.now() || !isAllowlisted(email)) return null;
    return { email, emailVerified: true };
  } catch {
    return null;
  }
}

export function verifyOwnerPassword(password: string): boolean {
  const stored = process.env.FACTORY_OWNER_PASSWORD_HASH;
  if (!stored) return false;
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  const candidate = scryptSync(password, Buffer.from(salt, "hex"), 32);
  const expected = Buffer.from(hash, "hex");
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

async function currentUser(): Promise<SessionUser | null> {
  // Proxy/middleware reads the cookie from the request; server components use next/headers.
  try {
    const jar = await cookies();
    return readToken(jar.get(COOKIE)?.value);
  } catch {
    const header = (await headers()).get("cookie") ?? "";
    const match = header.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
    return readToken(match ? decodeURIComponent(match[1]!) : undefined);
  }
}

export const auth = {
  async getSession(): Promise<{ data: { user: SessionUser } | null }> {
    const user = await currentUser();
    return { data: user ? { user } : null };
  },
  middleware(_opts: { loginUrl: string }) {
    return async (_request: NextRequest) => NextResponse.next();
  },
  handler() {
    const handle = async (request: Request) => {
      const path = new URL(request.url).pathname;
      if (path.endsWith("/sign-out")) {
        const res = NextResponse.json({ ok: true });
        res.cookies.delete(COOKIE);
        return res;
      }
      if (path.endsWith("/sign-in/email") && request.method === "POST") {
        const { email, password } = (await request.json().catch(() => ({}))) as { email?: string; password?: string };
        if (!email || !password || !isAllowlisted(email) || !verifyOwnerPassword(password)) {
          return NextResponse.json(
            { error: { message: "Invalid email or password", code: "INVALID_CREDENTIALS" } },
            { status: 401 },
          );
        }
        const res = NextResponse.json({ ok: true });
        res.cookies.set(COOKIE, sessionToken(email.trim().toLowerCase()), {
          httpOnly: true,
          sameSite: "lax",
          secure: true,
          path: "/",
          maxAge: MAX_AGE,
        });
        return res;
      }
      return NextResponse.json(
        { error: { message: "Sign-up is disabled; the owner account is configured locally", code: "SIGN_UP_DISABLED" } },
        { status: 403 },
      );
    };
    return { GET: handle, POST: handle, PUT: handle, DELETE: handle, PATCH: handle };
  },
};

export const assertOwner = cache(async () => {
  const { data } = await auth.getSession();
  if (!isOwner(data?.user)) throw new Error("an owner session is required");
});
