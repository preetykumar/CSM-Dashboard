/**
 * Product-classification helpers shared across routes.
 *
 * Kept in one place so the "is this an Axe Monitor ticket?" rule can't drift
 * between the product-grouping logic (routes/cached.ts) and the GitHub
 * dev-status filter (routes/github.ts).
 */

/**
 * True if a raw Zendesk product string classifies as Axe Monitor (formerly
 * "Comply"). Mirrors the Monitor branch of getTopLevelProduct().
 */
export function isMonitorProduct(rawProduct: string | null | undefined): boolean {
  if (!rawProduct) return false;
  const p = rawProduct.toLowerCase().trim();
  return (
    p.includes("monitor") ||
    p.includes("comply") ||
    p === "30minwarning" ||
    p.includes("auto_upgrade") ||
    p.includes("auto-upgrade")
  );
}

/**
 * True if a GitHub repo name belongs to the comply* family. Matches the main
 * repo (`comply`) as well as related repos (`qa-comply`, `docs-comply`,
 * `comply-on-demand`, …) — i.e. any repo whose name contains "comply".
 */
export function repoIsComply(repoName: string | null | undefined): boolean {
  return !!repoName && repoName.toLowerCase().includes("comply");
}
