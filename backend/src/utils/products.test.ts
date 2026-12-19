import { describe, expect, it } from "vitest";
import { isMonitorProduct, repoIsComply } from "./products.js";

describe("isMonitorProduct", () => {
  it.each([
    "axe_monitor",
    "Axe Monitor",
    "comply",
    "  COMPLY_enterprise  ",
    "30minwarning",
    "monitor_auto_upgrade",
    "auto-upgrade",
  ])("classifies %j as Axe Monitor", (product) => {
    expect(isMonitorProduct(product)).toBe(true);
  });

  it.each(["axe_devtools_web", "deque_university", "30minwarning_extra", ""])(
    "does not classify %j as Axe Monitor",
    (product) => {
      expect(isMonitorProduct(product)).toBe(false);
    }
  );

  it("treats a missing product as not Monitor", () => {
    expect(isMonitorProduct(null)).toBe(false);
    expect(isMonitorProduct(undefined)).toBe(false);
  });
});

describe("repoIsComply", () => {
  it.each(["comply", "qa-comply", "docs-comply", "comply-on-demand", "Comply-Legacy"])(
    "matches comply-family repo %j",
    (repo) => {
      expect(repoIsComply(repo)).toBe(true);
    }
  );

  it.each(["axe-core", "attest", "devtools-web", "", null, undefined])(
    "does not match %j",
    (repo) => {
      expect(repoIsComply(repo)).toBe(false);
    }
  );
});
