import { test, expect } from "@playwright/test";
import { mockApi } from "./helpers/mockApi";

/**
 * Smoke suite: drives the auth-gated SPA with mocked auth + API (see
 * helpers/mockApi.ts) and checks the key surfaces render and work. No real
 * Google login, backend, or data required.
 */

test.describe("Unauthenticated", () => {
  test("login page renders with a Google sign-in button", async ({ page }) => {
    await mockApi(page, { authenticated: false });
    await page.goto("/");

    await expect(page.getByRole("heading", { name: /Customer 360/i })).toBeVisible();
    await expect(page.locator(".google-login-btn")).toBeVisible();
  });
});

test.describe("Authenticated (admin)", () => {
  test.beforeEach(async ({ page }) => {
    await mockApi(page, { isAdmin: true });
  });

  test("loads the authed app, not the login page", async ({ page }) => {
    await page.goto("/");

    await expect(page.locator(".google-login-btn")).toHaveCount(0);
    await expect(page.getByText(/Good (morning|afternoon|evening)/i)).toBeVisible();
    await expect(page.locator(".chat-widget-button")).toBeVisible();
  });

  test("navigates to Customers and Portfolio views", async ({ page }) => {
    await page.goto("/customer");
    await expect(page).toHaveURL(/\/customer/);
    await expect(page.getByText(/My Customers/i)).toBeVisible();

    await page.goto("/portfolio");
    await expect(page.getByText(/My Portfolio/i)).toBeVisible();
  });
});

test.describe("Role selection (non-admin, no saved role)", () => {
  test("shows the role picker on first login", async ({ page }) => {
    await mockApi(page, { isAdmin: false, role: null });
    await page.goto("/");

    await expect(page.getByRole("heading", { name: /Welcome to Customer 360/i })).toBeVisible();
    await expect(page.getByRole("button", { name: /Customer Success Manager/i })).toBeVisible();
    await expect(page.getByRole("button", { name: /Technical Solution Architect/i })).toBeVisible();
  });
});

test.describe("Chat widget", () => {
  test.beforeEach(async ({ page }) => {
    await mockApi(page, { isAdmin: true });
  });

  test("opens from the floating button", async ({ page }) => {
    await page.goto("/");
    await page.locator(".chat-widget-button").click();
    await expect(page.locator(".chat-window")).toBeVisible();
  });

  test("resizes larger via the top-left corner handle", async ({ page }) => {
    await page.goto("/");
    await page.locator(".chat-widget-button").click();
    const win = page.locator(".chat-window");
    await expect(win).toBeVisible();

    const before = await win.boundingBox();
    const corner = page.locator(".chat-resize--corner");
    const cb = await corner.boundingBox();
    // Drag the corner up-and-left (window is anchored bottom-right → grows).
    await page.mouse.move(cb!.x + 3, cb!.y + 3);
    await page.mouse.down();
    await page.mouse.move(cb!.x - 150, cb!.y - 150, { steps: 12 });
    await page.mouse.up();

    const after = await win.boundingBox();
    expect(after!.width).toBeGreaterThan(before!.width);
    expect(after!.height).toBeGreaterThan(before!.height);
  });

  test("pops out into a separate window", async ({ page, context }) => {
    await page.goto("/");
    await page.locator(".chat-widget-button").click();
    await expect(page.locator(".chat-window")).toBeVisible();

    await page.getByRole("button", { name: /Pop chat out to a new window/i }).click();

    // Under the dev server, React StrictMode runs the portal effect twice: the first popup is opened and
    // immediately closed by the effect cleanup, then a second one opens. Look for the popup that is still
    // open and showing the chat rather than taking the first "page" event.
    await expect
      .poll(async () => {
        for (const p of context.pages()) {
          if (p !== page && !p.isClosed() && (await p.locator(".chat-window--popout").count()) > 0) return true;
        }
        return false;
      })
      .toBe(true);
  });
});
