import type { Page } from "@playwright/test";

/**
 * Mocks the backend `/api/**` surface so the auth-gated SPA can be driven in
 * Playwright without a real Google login, a running backend, or live data.
 * Register it BEFORE `page.goto`. Everything that isn't explicitly handled
 * returns `{}` so the UI never hangs waiting on the real backend/proxy.
 */
export interface MockApiOptions {
  /** Whether /api/auth/me reports a signed-in user. Default: true. */
  authenticated?: boolean;
  /** isAdmin on the auth response (admins bypass the role picker). Default: true. */
  isAdmin?: boolean;
  /** Saved role from /api/user/preferences (null => role picker shows for non-admins). Default: null. */
  role?: string | null;
  /** Portfolio accounts returned by /api/portfolio. Default: [] (empty state). */
  accounts?: unknown[];
  /** Overrides for the mocked user object. */
  user?: Partial<{ id: string; email: string; name: string; domain: string; picture: string }>;
}

const DEFAULT_USER = {
  id: "test-user",
  email: "tester@deque.com",
  name: "Test User",
  domain: "deque.com",
  picture: "",
};

export async function mockApi(page: Page, options: MockApiOptions = {}): Promise<void> {
  const authenticated = options.authenticated ?? true;
  const isAdmin = options.isAdmin ?? true;
  const role = options.role ?? null;
  const accounts = options.accounts ?? [];
  const user = { ...DEFAULT_USER, ...(options.user ?? {}) };

  await page.route("**/api/**", async (route) => {
    const { pathname, searchParams } = new URL(route.request().url());
    const method = route.request().method();
    const json = (body: unknown) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });

    // ── Auth ────────────────────────────────────────────────────────────
    if (pathname.endsWith("/api/auth/status")) {
      return json({ authEnabled: true, authenticated, allowedDomain: "deque.com" });
    }
    if (pathname.endsWith("/api/auth/me")) {
      return authenticated
        ? json({ authenticated: true, user, isAdmin })
        : json({ authenticated: false, user: null, isAdmin: false });
    }
    if (pathname.endsWith("/api/auth/logout")) {
      return json({ success: true });
    }

    // ── Role preference (null role => picker shows for non-admins) ───────
    if (pathname.endsWith("/api/user/preferences")) {
      if (method === "POST") return json({ success: true });
      return json({ email: user.email, role, calendly_url: null, calendly_token: null });
    }

    // ── Portfolio (Home / Customers / Portfolio views) ──────────────────
    if (pathname.endsWith("/api/portfolio")) {
      return json({
        role: searchParams.get("role") ?? "admin",
        email: searchParams.get("email") ?? "",
        accounts,
        totalCount: accounts.length,
        warnings: [],
      });
    }

    // ── Home calendar widget: it reads `events` and crashes on the `{}` default, and with no
    //    error boundary that unmounts the whole app (chat button included) a moment after load.
    if (pathname.endsWith("/api/calendar/events")) {
      return json({ events: [] });
    }

    // ── Chat agent (only if a test sends a message) ─────────────────────
    if (pathname.endsWith("/api/agent/chat")) {
      return json({ response: "Mocked assistant reply.", conversationId: "test-convo" });
    }
    if (pathname.endsWith("/api/agent/usage")) {
      return json({ model: "claude-opus-5", requests: 0, costUsd: { total: 0 } });
    }

    // ── Benign default so no real backend/proxy call ever fires ─────────
    return json({});
  });
}
