import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryCache } from "./cache.js";

describe("MemoryCache", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns a stored value before its TTL elapses", () => {
    const cache = new MemoryCache(60);
    cache.set("k", { n: 1 });
    vi.advanceTimersByTime(59_000);
    expect(cache.get("k")).toEqual({ n: 1 });
  });

  it("expires a value once its TTL has elapsed and drops it from the store", () => {
    const cache = new MemoryCache(60);
    cache.set("k", "v");
    vi.advanceTimersByTime(60_001);
    expect(cache.get("k")).toBeNull();
    expect(cache.size).toBe(0);
  });

  it("lets a per-entry TTL override the default", () => {
    const cache = new MemoryCache(60);
    cache.set("short", "v", 5);
    vi.advanceTimersByTime(5_001);
    expect(cache.get("short")).toBeNull();
  });

  it("invalidates only keys with the given prefix", () => {
    const cache = new MemoryCache();
    cache.set("renewals:a", 1);
    cache.set("renewals:b", 2);
    cache.set("health:a", 3);
    cache.invalidatePrefix("renewals:");
    expect(cache.get("renewals:a")).toBeNull();
    expect(cache.get("renewals:b")).toBeNull();
    expect(cache.get("health:a")).toBe(3);
  });
});
