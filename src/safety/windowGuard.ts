import type { AppConfig } from "../config.js";
import type { WindowInfo } from "../computer/driver.js";

export type WindowGuardResult =
  | { allowed: true }
  | { allowed: false; reason: string; matchedRule: string; windowTitle: string; processName: string };

export function hasWindowGuardRules(config: AppConfig): boolean {
  return (
    config.computerUseDenyWindows.length > 0 ||
    config.computerUseAllowWindows.length > 0
  );
}

export function checkWindowAllowed(
  config: AppConfig,
  win: WindowInfo | undefined,
): WindowGuardResult {
  if (!hasWindowGuardRules(config)) {
    return { allowed: true };
  }
  const title = (win?.title ?? "").trim();
  const proc = (win?.processName ?? "").trim();
  const haystack = `${title} ${proc}`.toLowerCase();

  for (const rule of config.computerUseDenyWindows) {
    if (haystack.includes(rule)) {
      return {
        allowed: false,
        reason: `Window '${title || "(unknown)"}' (${proc || "unknown"}) is blocked by COMPUTER_USE_DENY_WINDOWS rule '${rule}'`,
        matchedRule: rule,
        windowTitle: title,
        processName: proc,
      };
    }
  }

  if (config.computerUseAllowWindows.length > 0) {
    const matched = config.computerUseAllowWindows.some((rule) =>
      haystack.includes(rule),
    );
    if (!matched) {
      return {
        allowed: false,
        reason: `Window '${title || "(unknown)"}' (${proc || "unknown"}) is not allowed by COMPUTER_USE_ALLOW_WINDOWS`,
        matchedRule: "allowlist",
        windowTitle: title,
        processName: proc,
      };
    }
  }

  return { allowed: true };
}
