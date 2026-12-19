import fs from "node:fs";
import path from "node:path";

export class KillSwitch {
  private engaged = false;
  private reason = "";
  private readonly stopFile: string;

  constructor(confDir: string) {
    this.stopFile = path.join(confDir, "STOP");
  }

  engage(reason: string): void {
    this.engaged = true;
    this.reason = reason;
  }

  reset(): void {
    this.engaged = false;
    this.reason = "";
    try {
      if (fs.existsSync(this.stopFile)) fs.unlinkSync(this.stopFile);
    } catch {
      // ignore
    }
  }

  check(): { stopped: false } | { stopped: true; reason: string } {
    if (this.engaged) {
      return { stopped: true, reason: this.reason || "kill switch engaged" };
    }
    try {
      if (fs.existsSync(this.stopFile)) {
        return {
          stopped: true,
          reason: `stop file present (${this.stopFile})`,
        };
      }
    } catch {
      // ignore
    }
    return { stopped: false };
  }

  assertAllowed(): void {
    const status = this.check();
    if (status.stopped) {
      throw new Error(`Computer Use stopped by kill switch: ${status.reason}`);
    }
  }
}
