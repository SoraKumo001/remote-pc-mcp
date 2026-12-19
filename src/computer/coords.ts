import crypto from "node:crypto";
import type { Rect } from "./driver.js";

export type CoordSpace = "image" | "physical" | "normalized";

export interface CaptureContext {
  captureId: string;
  originalBounds: Rect;
  imageWidth: number;
  imageHeight: number;
  createdAt: number;
}

export class CoordinateMapper {
  private readonly captures = new Map<string, CaptureContext>();
  private latestCaptureId: string | null = null;
  private readonly maxHistory: number;

  constructor(maxHistory = 16) {
    this.maxHistory = maxHistory;
  }

  recordCapture(originalBounds: Rect, imageWidth: number, imageHeight: number): CaptureContext {
    const captureId = `cap_${crypto.randomBytes(6).toString("hex")}`;
    const ctx: CaptureContext = {
      captureId,
      originalBounds: { ...originalBounds },
      imageWidth,
      imageHeight,
      createdAt: Date.now(),
    };
    this.captures.set(captureId, ctx);
    this.latestCaptureId = captureId;

    if (this.captures.size > this.maxHistory) {
      const oldestKey = this.captures.keys().next().value;
      if (oldestKey) this.captures.delete(oldestKey);
    }
    return ctx;
  }

  getCapture(captureId?: string): CaptureContext | null {
    if (captureId) {
      return this.captures.get(captureId) ?? null;
    }
    if (!this.latestCaptureId) return null;
    return this.captures.get(this.latestCaptureId) ?? null;
  }

  toPhysical(
    x: number,
    y: number,
    space: CoordSpace = "image",
    captureId?: string,
  ): { x: number; y: number } {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error("Coordinates must be finite numbers");
    }

    if (space === "physical") {
      return { x: Math.round(x), y: Math.round(y) };
    }

    const ctx = this.getCapture(captureId);
    if (!ctx) {
      throw new Error(
        `No capture context found${captureId ? ` for captureId=${captureId}` : ""}. Call screen_capture first or use coordSpace='physical'.`,
      );
    }

    if (space === "normalized") {
      if (x < 0 || x > 1000 || y < 0 || y > 1000) {
        throw new Error("Normalized coordinates must be within 0..1000");
      }
      const px = ctx.originalBounds.x + (x / 1000) * Math.max(1, ctx.originalBounds.width - 1);
      const py = ctx.originalBounds.y + (y / 1000) * Math.max(1, ctx.originalBounds.height - 1);
      return { x: Math.round(px), y: Math.round(py) };
    }

    // space === "image"
    const scaleX = ctx.originalBounds.width / Math.max(1, ctx.imageWidth);
    const scaleY = ctx.originalBounds.height / Math.max(1, ctx.imageHeight);
    return {
      x: Math.round(ctx.originalBounds.x + x * scaleX),
      y: Math.round(ctx.originalBounds.y + y * scaleY),
    };
  }
}
