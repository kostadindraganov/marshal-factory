"use client";

// Local auth client shim: same shape the forms expect from Neon Auth.
type Result = { error: { message?: string; code?: string } | null };

async function post(path: string, body: unknown): Promise<Result> {
  try {
    const res = await fetch(`/api/auth${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
    });
    if (res.ok) return { error: null };
    const data = (await res.json().catch(() => null)) as { error?: { message?: string; code?: string } } | null;
    return { error: data?.error ?? { message: `Request failed (${res.status})` } };
  } catch (error) {
    return { error: { message: error instanceof Error ? error.message : String(error) } };
  }
}

export const authClient = {
  signIn: { email: (input: { email: string; password: string }) => post("/sign-in/email", input) },
  signUp: { email: (input: { email: string; password: string; name?: string }) => post("/sign-up/email", input) },
  emailOtp: {
    verifyEmail: (input: { email: string; otp: string }) => post("/email-otp/verify-email", input),
    sendVerificationOtp: (input: { email: string; type: string }) => post("/email-otp/send-verification-otp", input),
  },
  signOut: () => post("/sign-out", {}),
};
