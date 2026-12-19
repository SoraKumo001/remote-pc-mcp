import { describe, expect, it } from "vitest";
import { CoordinateMapper } from "../src/computer/coords.js";

describe("CoordinateMapper", () => {
  it("maps resized image coordinates back to physical coordinates on primary monitor", () => {
    const mapper = new CoordinateMapper();
    const ctx = mapper.recordCapture(
      { x: 0, y: 0, width: 1920, height: 1080 },
      1280,
      720,
    );
    expect(mapper.toPhysical(640, 360, "image", ctx.captureId)).toEqual({
      x: 960,
      y: 540,
    });
    expect(mapper.toPhysical(1280, 720, "image")).toEqual({
      x: 1920,
      y: 1080,
    });
  });

  it("handles negative virtual screen offsets on multi-monitor setups", () => {
    const mapper = new CoordinateMapper();
    mapper.recordCapture(
      { x: -1920, y: -120, width: 3840, height: 1200 },
      1280,
      400,
    );
    expect(mapper.toPhysical(0, 0, "image")).toEqual({ x: -1920, y: -120 });
    expect(mapper.toPhysical(640, 200, "image")).toEqual({ x: 0, y: 480 });
  });

  it("maps normalized 0..1000 coordinates", () => {
    const mapper = new CoordinateMapper();
    mapper.recordCapture({ x: 100, y: 200, width: 1001, height: 501 }, 1001, 501);
    expect(mapper.toPhysical(0, 0, "normalized")).toEqual({ x: 100, y: 200 });
    expect(mapper.toPhysical(1000, 1000, "normalized")).toEqual({ x: 1100, y: 700 });
    expect(mapper.toPhysical(500, 500, "normalized")).toEqual({ x: 600, y: 450 });
  });

  it("passes physical coordinates through without a capture", () => {
    const mapper = new CoordinateMapper();
    expect(mapper.toPhysical(123.6, 456.2, "physical")).toEqual({ x: 124, y: 456 });
    expect(() => mapper.toPhysical(10, 10, "image")).toThrow(/No capture context/);
  });
});
