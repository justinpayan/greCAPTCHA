import { NextResponse, type NextRequest } from "next/server";

import { logIncoming } from "@/lib/request-log";

const SESSION_COOKIE = "rc_session";

const ALWAYS_OPEN = new Set([
  // The landing page; it renders the dashboard itself once there is a valid session.
  "/",
  "/about",
  "/login",
  "/signup",
  "/api/session",
  "/api/signup",
  "/api/account/security",
  "/account/verify-email",
  "/account/forgot-password",
  "/account/reset-password",
  "/account/challenge",
  "/api/health",
  "/seb/start",
  "/seb/quit",
  "/seb-guide",
]);

function requestOrigin(request: NextRequest): string {
  const host = request.headers.get("host");
  if (!host) return request.nextUrl.origin;
  const forwardedProto = request.headers
    .get("x-forwarded-proto")
    ?.split(",")[0]
    ?.trim();
  const protocol =
    forwardedProto ||
    (/^(localhost|127\.|\[::1\])/.test(host) ? "http" : "https");
  return `${protocol}://${host}`;
}

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const forwarded = new Headers(request.headers);
  forwarded.set("x-rc-request-path", pathname + request.nextUrl.search);
  const next = () => NextResponse.next({ request: { headers: forwarded } });
  const method = request.method;
  const host = request.headers.get("host") ?? "";
  const forwardedProto = request.headers
    .get("x-forwarded-proto")
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();

  // Railway terminates TLS before forwarding to the container. Only trust an explicit forwarded
  // plaintext protocol in production; an absent header is also how the internal health probe
  // reaches the service and must not be redirected.
  if (
    process.env.NODE_ENV === "production" &&
    forwardedProto === "http" &&
    pathname !== "/api/health" &&
    !/^(localhost|127\.|\[::1\])/.test(host)
  ) {
    const target = request.nextUrl.clone();
    target.protocol = "https";
    return NextResponse.redirect(target, 308);
  }

  const sebConfig = process.env.SEB_CONFIG_URL;
  const configPath = sebConfig ? URL.parse(sebConfig, "https://localhost")?.pathname : undefined;
  if (ALWAYS_OPEN.has(pathname) || (pathname === configPath && pathname.endsWith(".seb"))) {
    logIncoming(method, pathname, "open");
    return next();
  }
  if (request.cookies.get(SESSION_COOKIE)?.value) {
    logIncoming(method, pathname, "session presented");
    return next();
  }
  if (request.cookies.has("__Host-rc_seb") && /^\/(?:api\/attempts|attempt)\/[^/]+(?:\/|$)/.test(pathname)) {
    return next();
  }
  if (pathname.startsWith("/api/")) {
    logIncoming(method, pathname, "401 no session");
    return NextResponse.json({ error: "Not authorised." }, { status: 401 });
  }

  logIncoming(method, pathname, "redirect to /login");
  const target = new URL("/login", requestOrigin(request));
  if (pathname !== "/") target.searchParams.set("next", pathname);
  return NextResponse.redirect(target);
}

export const config = {
  // Static files under public/figures are served to everyone, including the signed-out landing page.
  matcher: ["/((?!_next/static|_next/image|favicon.ico|figures/).*)"],
};
