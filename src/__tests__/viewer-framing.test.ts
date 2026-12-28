import { describe, expect, it } from "vitest";
import { effectiveInset, fitDistance } from "@/lib/viewer-framing";

describe("effectiveInset", () => {
  it("keeps the inset when enough width is left beside it", () => {
    expect(effectiveInset(1000, 304)).toBe(304);
  });

  it("drops the inset when the free area would be too narrow", () => {
    expect(effectiveInset(350, 304)).toBe(0);
  });

  it("is zero without an overlay", () => {
    expect(effectiveInset(1000, 0)).toBe(0);
  });
});

describe("fitDistance", () => {
  const base = { radius: 50, vFovDeg: 50, height: 800 };

  it("moves back when the inset makes the free area portrait", () => {
    const full = fitDistance({ ...base, freeWidth: 1000 });
    expect(fitDistance({ ...base, freeWidth: 696 })).toBeGreaterThan(full);
  });

  it("is unchanged when height is still the limit beside the inset", () => {
    const full = fitDistance({ ...base, freeWidth: 1600 });
    expect(fitDistance({ ...base, freeWidth: 1296 })).toBeCloseTo(full);
  });

  it("stays finite before the viewport has a size", () => {
    expect(Number.isFinite(fitDistance({ ...base, freeWidth: 0, height: 0 }))).toBe(true);
  });
});
