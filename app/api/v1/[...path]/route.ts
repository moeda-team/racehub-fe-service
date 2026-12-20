import { NextRequest } from "next/server";

// Run the BFF next to the backend VPS (Indonesia). Without this Vercel runs the
// function in iad1 (US East) and every call crosses the Pacific twice.
export const preferredRegion = "sin1";

const backendBase = (process.env.BACKEND_API_URL ?? "http://localhost:3001").replace(/\/$/, "");
const csrfExempt = new Set(["organizers/login", "organizers/register", "admin/login", "payments/notification"]);

// Only methods without a body and without side effects are retried: a retried
// POST could create a second registration/payment.
const retryableMethods = new Set(["GET", "HEAD"]);
// Gateway errors produced by the reverse proxy in front of the API container
// when it momentarily cannot reach it.
const retryableStatuses = new Set([502, 503, 504]);
const retryDelayMs = 300;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function proxy(request: NextRequest, context: { params: Promise<{ path: string[] }> }) {
  const { path } = await context.params;
  const route = path.join("/");
  const unsafe = !["GET", "HEAD", "OPTIONS"].includes(request.method);
  const isPublic = request.headers.get("x-racehub-public") === "1";
  const session = isPublic
    ? undefined
    : request.cookies.get("racehub_session")?.value;
  if (unsafe && session && !csrfExempt.has(route)) {
    const csrfCookie = request.cookies.get("racehub_csrf")?.value;
    if (!csrfCookie || request.headers.get("x-csrf-token") !== csrfCookie) {
      return Response.json({ error: "csrf validation failed" }, { status: 403 });
    }
    const origin = request.headers.get("origin");
    if (origin && origin !== request.nextUrl.origin) {
      return Response.json({ error: "cross-origin request rejected" }, { status: 403 });
    }
  }

  const headers = new Headers(request.headers);
  headers.delete("host");
  headers.delete("x-racehub-public");
  if (isPublic) {
    // An organizer session must never alter the representation of an endpoint
    // explicitly requested as public (e.g. event detail with quota_remaining).
    headers.delete("cookie");
    headers.delete("authorization");
  }
  headers.set("x-forwarded-proto", request.nextUrl.protocol.replace(":", ""));
  headers.set("x-racehub-bff", "1");
  const target = new URL(`/api/v1/${route}`, backendBase);
  target.search = request.nextUrl.search;
  const init = {
    method: request.method,
    headers,
    body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body,
    // Required when forwarding a ReadableStream request body in Node.
    duplex: "half",
    cache: "no-store",
  } as RequestInit;

  const maxAttempts = retryableMethods.has(request.method) ? 2 : 1;
  for (let attempt = 1; ; attempt++) {
    const last = attempt >= maxAttempts;
    try {
      const response = await fetch(target, init);
      if (!last && retryableStatuses.has(response.status)) {
        console.warn(`[bff] ${request.method} /api/v1/${route} -> ${response.status}, retrying`);
        // Drain (not cancel) the small gateway error page: Next's patched fetch
        // tees the body and cancel() on one branch never resolves.
        await response.arrayBuffer().catch(() => undefined);
        await sleep(retryDelayMs);
        continue;
      }
      return new Response(response.body, { status: response.status, headers: response.headers });
    } catch (error) {
      console.error(`[bff] ${request.method} /api/v1/${route} attempt ${attempt} failed`, error);
      if (last) {
        return Response.json({ error: "backend unavailable" }, { status: 502 });
      }
      await sleep(retryDelayMs);
    }
  }
}

export const GET = proxy;
export const POST = proxy;
export const PUT = proxy;
export const PATCH = proxy;
export const DELETE = proxy;
export const OPTIONS = proxy;
