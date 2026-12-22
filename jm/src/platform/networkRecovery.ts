import { useEffect, useRef, useState } from "react";
import {
  clearPendingNativeNetworkChange,
  consumePendingNativeNetworkChange,
  NATIVE_APP_RESUMED_EVENT,
} from "./shell";

export const NETWORK_CHANGED_EVENT = "jm:network-changed";
export const NETWORK_RECOVERED_EVENT = "jm:network-recovered";
export const FOREGROUND_RECOVER_EVENT = "jm:foreground-recover";

export const FOREGROUND_RETRY_DELAYS = [3000, 10000] as const;

const MERGE_WINDOW_MS = 1200;

export type RecoveryKind = "network" | "foreground" | "delayed";

type NetworkChangedDetail = {
  gen?: number;
  major?: boolean;
  source?: string;
};

let lastMajorAt = 0;
let lastForegroundAt = 0;
let majorInFlight: Promise<void> | null = null;
let pendingVisibleRecovery: string | null = null;

/**
 * Directly notifies pages that the backend has already reset network state
 * (e.g. after `api_config_set_socks_proxy` returned `true`).
 * Does NOT call `api_network_reset` again.
 */
export function emitNetworkRecovered(source = "proxy"): void {
  const now = Date.now();
  lastMajorAt = now;
  // Reset the native pools immediately, but wake pages only once they are visible.
  if (document.hidden) {
    pendingVisibleRecovery = source;
    return;
  }
  pendingVisibleRecovery = null;
  lastForegroundAt = now;
  window.dispatchEvent(new CustomEvent(NETWORK_RECOVERED_EVENT, { detail: { source } }));
}

function triggerForegroundRecover(source: string): void {
  if (document.hidden) return;
  if (pendingVisibleRecovery !== null) {
    emitNetworkRecovered(pendingVisibleRecovery);
    return;
  }
  const now = Date.now();
  if (majorInFlight) return;
  if (now - lastMajorAt < MERGE_WINDOW_MS) return;
  if (now - lastForegroundAt < MERGE_WINDOW_MS) return;
  lastForegroundAt = now;
  window.dispatchEvent(new CustomEvent(FOREGROUND_RECOVER_EVENT, { detail: { source } }));
}

function triggerMajorNetworkRecover(source: string): void {
  const now = Date.now();
  if (majorInFlight) return;
  if (now - lastMajorAt < MERGE_WINDOW_MS) return;

  const task = (async () => {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("api_network_reset", { major: true });
    } catch {
      // An unsuccessful reset must not consume the next recovery opportunity.
      return;
    } finally {
      majorInFlight = null;
    }
    emitNetworkRecovered(source);
  })();

  majorInFlight = task;
}

/**
 * Installs the app-wide recovery scheduler. Mount once in `AppRoutes`.
 */
export function installNetworkRecoveryScheduler(): () => void {
  const onNetworkChanged = (event: Event) => {
    const detail = (event as CustomEvent<NetworkChangedDetail>).detail;
    clearPendingNativeNetworkChange(detail?.gen);
    const isMajor = detail?.major !== false;
    const source = detail?.source ?? "network-changed";
    if (isMajor) {
      triggerMajorNetworkRecover(source);
    } else {
      triggerForegroundRecover(source);
    }
  };

  const onOnline = () => {
    triggerMajorNetworkRecover("online");
  };

  const onAppResumed = () => {
    triggerForegroundRecover("app-resumed");
  };

  const onVisibilityChange = () => {
    if (document.visibilityState === "visible") {
      triggerForegroundRecover("visibility");
    }
  };

  window.addEventListener(NETWORK_CHANGED_EVENT, onNetworkChanged);
  window.addEventListener("online", onOnline);
  window.addEventListener(NATIVE_APP_RESUMED_EVENT, onAppResumed);
  document.addEventListener("visibilitychange", onVisibilityChange);

  // Pick up any native network change that occurred before React mounted.
  const missed = consumePendingNativeNetworkChange();
  if (missed) {
    if (missed.major) {
      triggerMajorNetworkRecover("native-initial");
    } else {
      triggerForegroundRecover("native-initial");
    }
  }

  return () => {
    window.removeEventListener(NETWORK_CHANGED_EVENT, onNetworkChanged);
    window.removeEventListener("online", onOnline);
    window.removeEventListener(NATIVE_APP_RESUMED_EVENT, onAppResumed);
    document.removeEventListener("visibilitychange", onVisibilityChange);
  };
}

/**
 * Subscribes a failing screen/widget to unified network & foreground recovery,
 * plus an optional bounded foreground delayed retry (3s, 10s, max 2 times)
 * to cover VPN node switches that do not emit Android connectivity callbacks.
 */
export function useFailureRecovery(options: {
  hasFailure: boolean;
  busy?: boolean;
  onRecover: (kind: RecoveryKind) => void;
  enableDelayedRetry?: boolean;
}): void {
  const { hasFailure, busy = false, onRecover, enableDelayedRetry = true } = options;
  const hasFailureRef = useRef(hasFailure);
  const busyRef = useRef(busy);
  const onRecoverRef = useRef(onRecover);
  const delayedCountRef = useRef(0);
  const [delayedTick, setDelayedTick] = useState(0);
  const timerRef = useRef<number | null>(null);
  const settleTimerRef = useRef<number | null>(null);

  hasFailureRef.current = hasFailure;
  busyRef.current = busy;
  onRecoverRef.current = onRecover;

  const clearTimer = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const clearSettleTimer = () => {
    if (settleTimerRef.current !== null) {
      window.clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
  };

  useEffect(() => {
    const handleRecovered = () => {
      clearTimer();
      clearSettleTimer();
      delayedCountRef.current = 0;
      if (!hasFailureRef.current) return;
      onRecoverRef.current("network");
    };

    const handleForeground = () => {
      clearTimer();
      clearSettleTimer();
      delayedCountRef.current = 0;
      if (!hasFailureRef.current || busyRef.current) return;
      onRecoverRef.current("foreground");
    };

    const handleVisibility = () => {
      if (document.hidden) clearTimer();
    };

    window.addEventListener(NETWORK_RECOVERED_EVENT, handleRecovered);
    window.addEventListener(FOREGROUND_RECOVER_EVENT, handleForeground);
    document.addEventListener("visibilitychange", handleVisibility);

    return () => {
      clearTimer();
      clearSettleTimer();
      window.removeEventListener(NETWORK_RECOVERED_EVENT, handleRecovered);
      window.removeEventListener(FOREGROUND_RECOVER_EVENT, handleForeground);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, []);

  useEffect(() => {
    clearTimer();
    clearSettleTimer();
    if (!hasFailure) {
      if (!busy && delayedCountRef.current > 0) {
        // Wait briefly before resetting so async retry kicks (e.g. reader pump)
        // cannot accidentally clear the retry counter mid-transition.
        settleTimerRef.current = window.setTimeout(() => {
          settleTimerRef.current = null;
          if (!hasFailureRef.current && !busyRef.current) {
            delayedCountRef.current = 0;
          }
        }, 150);
      }
      return clearSettleTimer;
    }
    if (!enableDelayedRetry || busy || document.hidden) return;
    const attempt = delayedCountRef.current;
    if (attempt >= FOREGROUND_RETRY_DELAYS.length) return;

    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      if (!hasFailureRef.current || busyRef.current || document.hidden) return;
      if (delayedCountRef.current >= FOREGROUND_RETRY_DELAYS.length) return;
      delayedCountRef.current += 1;
      setDelayedTick((tick) => tick + 1);
      onRecoverRef.current("delayed");
    }, FOREGROUND_RETRY_DELAYS[attempt]);

    return clearTimer;
  }, [busy, delayedTick, enableDelayedRetry, hasFailure]);
}
