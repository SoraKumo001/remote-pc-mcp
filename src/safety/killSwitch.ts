import fs from "node:fs";
import path from "node:path";

export type KillSwitchEngageListener = (reason: string) => void | Promise<void>;

export class KillSwitch {
  private engaged = false;
  private reason = "";
  private readonly stopFile: string;
  private readonly engageListeners = new Set<KillSwitchEngageListener>();
  private stopFileNotified = false;

  constructor(confDir: string) {
    this.stopFile = path.join(confDir, "STOP");
  }

  onEngage(listener: KillSwitchEngageListener): () => void {
    this.engageListeners.add(listener);
    return () => {
      this.engageListeners.delete(listener);
    };
  }

  private notifyEngage(reason: string): Promise<void> {
    if (this.engageListeners.size === 0) return Promise.resolve();
    const tasks: Array<Promise<unknown>> = [];
    for (const listener of [...this.engageListeners]) {
      try {
        const res = listener(reason);
        if (res && typeof (res as Promise<unknown>).then === "function") {
          tasks.push((res as Promise<unknown>).catch(() => {}));
        }
      } catch {
        // never break killSwitch activation due to a listener failure
      }
    }
    return tasks.length > 0 ? Promise.allSettled(tasks).then(() => {}) : Promise.resolve();
  }

  engage(reason: string): void {
    this.engaged = true;
    this.reason = reason;
    void this.notifyEngage(this.reason || "kill switch engaged");
  }

  async engageAndWait(reason: string): Promise<void> {
    this.engaged = true;
    this.reason = reason;
    await this.notifyEngage(this.reason || "kill switch engaged");
  }

  reset(): void {
    this.engaged = false;
    this.reason = "";
    this.stopFileNotified = false;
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
        const reason = `stop file present (${this.stopFile})`;
        if (!this.stopFileNotified) {
          this.stopFileNotified = true;
          void this.notifyEngage(reason);
        }
        return {
          stopped: true,
          reason,
        };
      }
      this.stopFileNotified = false;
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
