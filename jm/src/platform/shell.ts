/**
 * Android shell integration.
 *
 * `MainActivity` installs `window.JMShell` on Android only. Everything the web
 * layer cannot do by itself lives behind it:
 *
 * - immersive system bars (a reader wants the whole panel; Tauri/edge-to-edge
 *   exposes no command for it),
 * - keeping the screen awake while a chapter is on screen,
 * - routing the volume keys to the page turn instead of the volume stream,
 * - turning the soft-keyboard report of `tauri-plugin-edge-to-edge` into a
 *   state the layout can react to.
 *
 * Every function degrades to a no-op when the bridge is absent (desktop Tauri,
 * plain browser, the Playwright suite), so call sites never branch on platform.
 */

type ShellBridge = {
  setImmersive?: (enabled: boolean) => void;
  setKeepScreenOn?: (enabled: boolean) => void;
  setVolumeKeyPaging?: (enabled: boolean) => void;
  setBackInterception?: (enabled: boolean) => void;
  networkGeneration?: () => number;
};

/** `+1` = next page, `-1` = previous page. */
export type VolumeKeyHandler = (delta: 1 | -1) => void;

/** Returns true when it dealt with the back gesture itself. */
export type BackHandler = () => boolean;

type ShellWindow = Window & {
  JMShell?: ShellBridge;
  __jmConsumeBack?: () => boolean;
  __jmVolumeKey?: (delta: number) => void;
  __jmNetworkChanged?: (gen: number, major: boolean) => void;
  __jmAppResumed?: () => void;
};

export type NativeNetworkChange = {
  gen: number;
  major: boolean;
};

export const NATIVE_APP_RESUMED_EVENT = "jm:app-resumed";

let lastSeenNetworkGeneration = 0;
let pendingNativeNetworkChange: NativeNetworkChange | null = null;

export function readNetworkGeneration(): number {
  const bridge = shellBridge();
  if (typeof bridge?.networkGeneration !== "function") return 0;
  try {
    const gen = Number(bridge.networkGeneration());
    return Number.isFinite(gen) && gen > 0 ? gen : 0;
  } catch {
    return 0;
  }
}

export function clearPendingNativeNetworkChange(gen?: number): void {
  if (!pendingNativeNetworkChange) return;
  if (gen === undefined || pendingNativeNetworkChange.gen <= gen) {
    pendingNativeNetworkChange = null;
  }
}

export function consumePendingNativeNetworkChange(): NativeNetworkChange | null {
  const nativeGen = readNetworkGeneration();
  if (nativeGen > lastSeenNetworkGeneration) {
    lastSeenNetworkGeneration = nativeGen;
    pendingNativeNetworkChange = {
      gen: nativeGen,
      major: true,
    };
  }
  const next = pendingNativeNetworkChange;
  pendingNativeNetworkChange = null;
  return next;
}

function handleNativeNetworkChanged(gen: number, major: boolean): void {
  const normalizedGen = typeof gen === "number" && Number.isFinite(gen) ? gen : 0;
  if (normalizedGen > 0 && normalizedGen <= lastSeenNetworkGeneration) return;
  if (normalizedGen > lastSeenNetworkGeneration) {
    lastSeenNetworkGeneration = normalizedGen;
  }
  const isMajor = Boolean(major);
  pendingNativeNetworkChange = {
    gen: Math.max(normalizedGen, pendingNativeNetworkChange?.gen ?? 0),
    major: Boolean(pendingNativeNetworkChange?.major || isMajor),
  };
  window.dispatchEvent(
    new CustomEvent("jm:network-changed", {
      detail: { gen: normalizedGen, major: isMajor, source: "native" },
    }),
  );
}

function handleNativeAppResumed(): void {
  window.dispatchEvent(new CustomEvent(NATIVE_APP_RESUMED_EVENT, { detail: { source: "native-resume" } }));
}

const KEYBOARD_OPEN_CLASS = "jm-keyboard-open";
/** Mirrors the plugin's `--keyboard-height`, in CSS pixels. */
const KEYBOARD_HEIGHT_VAR = "--jm-keyboard-height";

export function shellBridge(): ShellBridge | null {
  const bridge = (window as ShellWindow).JMShell;
  return bridge ?? null;
}

/** True on the Android shell, i.e. where the system bars can be driven. */
export function hasAndroidShell(): boolean {
  return typeof shellBridge()?.setImmersive === "function";
}

/**
 * Hides (or restores) the status and navigation bars. While hidden the
 * edge-to-edge plugin reports zero insets, so `--safe-area-*` collapses to
 * `0px` and the safe-area padding disappears with the bars: the caller does not
 * have to compensate for it.
 */
export function setImmersive(enabled: boolean): void {
  const bridge = shellBridge();
  if (typeof bridge?.setImmersive !== "function") return;
  try {
    bridge.setImmersive(enabled);
  } catch {
    // Bridge present but unusable — nothing else to do.
  }
}

/**
 * Keeps the display on while a chapter is open. Without it Android dims the
 * panel after the system timeout in the middle of a page.
 */
export function setKeepScreenOn(enabled: boolean): void {
  const bridge = shellBridge();
  if (typeof bridge?.setKeepScreenOn !== "function") return;
  try {
    bridge.setKeepScreenOn(enabled);
  } catch {
    // ignore
  }
}

let volumeHandler: VolumeKeyHandler | null = null;

function dispatchVolumeKey(delta: number): void {
  volumeHandler?.(delta >= 0 ? 1 : -1);
}

/**
 * The Android back button / gesture, newest registration first.
 *
 * Tauri's generated `TauriActivity` leaves back navigation to us
 * (`handleBackNavigation = false`) *and* disables the legacy key path, so on
 * Android 15+ — where predictive back is on by default — an unhandled back
 * press finishes the activity: the app disappears from the reader. The native
 * side therefore asks this registry first and only falls through to WebView
 * history (then to `finish()`) when nobody claims the gesture.
 */
const backHandlers: BackHandler[] = [];

export function registerBackHandler(handler: BackHandler): () => void {
  backHandlers.push(handler);
  (window as ShellWindow).__jmConsumeBack = consumeBack;
  const bridge = shellBridge();
  if (typeof bridge?.setBackInterception === "function") {
    try {
      bridge.setBackInterception(true);
    } catch {
      // ignore
    }
  }
  return () => {
    const index = backHandlers.lastIndexOf(handler);
    if (index >= 0) backHandlers.splice(index, 1);
    if (backHandlers.length === 0) {
      const current = shellBridge();
      if (typeof current?.setBackInterception === "function") {
        try {
          current.setBackInterception(false);
        } catch {
          // ignore
        }
      }
    }
  };
}

/** Called from native; true means the page handled the gesture. */
export function consumeBack(): boolean {
  for (let i = backHandlers.length - 1; i >= 0; i -= 1) {
    try {
      if (backHandlers[i]()) return true;
    } catch {
      // A broken handler must not block the gesture.
    }
  }
  return false;
}

/**
 * Registers (or clears) the volume-key page turn. The native side only
 * swallows the volume keys while a handler is installed, so leaving the reader
 * gives the volume rocker back to the volume stream.
 */
export function setVolumeKeyPaging(handler: VolumeKeyHandler | null): void {
  volumeHandler = handler;
  (window as ShellWindow).__jmVolumeKey = dispatchVolumeKey;
  const bridge = shellBridge();
  if (typeof bridge?.setVolumeKeyPaging === "function") {
    try {
      bridge.setVolumeKeyPaging(handler !== null);
    } catch {
      // ignore
    }
  }
}

export function isKeyboardOpen(): boolean {
  return document.documentElement.classList.contains(KEYBOARD_OPEN_CLASS);
}

/**
 * Height of the soft keyboard in CSS pixels, or 0 when it is down. Android
 * draws the IME *over* the WebView (edge-to-edge does not resize it), so the
 * layout has to make room itself — see the `jm-keyboard-open` rules in index.css.
 */
export function keyboardHeight(): number {
  const raw = getComputedStyle(document.documentElement).getPropertyValue(KEYBOARD_HEIGHT_VAR);
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Wires the shell up and returns a cleanup function.
 */
export function initShell(): () => void {
  const shellWindow = window as ShellWindow;
  shellWindow.__jmConsumeBack = consumeBack;
  shellWindow.__jmVolumeKey = dispatchVolumeKey;
  shellWindow.__jmNetworkChanged = handleNativeNetworkChanged;
  shellWindow.__jmAppResumed = handleNativeAppResumed;

  // Capture any native network change that already fired before WebView was ready.
  const initialGen = readNetworkGeneration();
  if (initialGen > lastSeenNetworkGeneration) {
    lastSeenNetworkGeneration = initialGen;
    pendingNativeNetworkChange = { gen: initialGen, major: true };
  }

  const bridge = shellBridge();
  const root = document.documentElement;
  // Lets CSS target the Android shell only (see the 16px field rule: WebView
  // zooms the whole page when a focused control is smaller than that).
  if (bridge) root.dataset.shell = "android";

  /**
   * `tauri-plugin-edge-to-edge` reports the keyboard through `safeAreaChanged`
   * and by writing `--keyboard-height` on <html>. Mirror it into a class so the
   * stylesheet can react without a style-query.
   */
  const onSafeAreaChanged = (event: Event) => {
    const detail = (event as CustomEvent<{ keyboardHeight?: number; keyboardVisible?: boolean }>)
      .detail;
    const height = Number(detail?.keyboardHeight ?? 0);
    root.style.setProperty(
      KEYBOARD_HEIGHT_VAR,
      `${Number.isFinite(height) && height > 0 ? height : 0}px`,
    );
    root.classList.toggle(KEYBOARD_OPEN_CLASS, Boolean(detail?.keyboardVisible));
  };
  window.addEventListener("safeAreaChanged", onSafeAreaChanged);

  /**
   * Chromium scrolls a focused field into view only as far as the document
   * allows; with the IME drawn over the WebView the bottom of the page has to
   * be reachable, which the padding in index.css provides. The nudge below
   * then centres the field in what is left of the viewport.
   */
  const onFocusIn = (event: Event) => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement) && !(target instanceof HTMLTextAreaElement)) return;
    window.setTimeout(() => {
      if (!root.classList.contains(KEYBOARD_OPEN_CLASS)) return;
      try {
        target.scrollIntoView({ block: "center", inline: "nearest" });
      } catch {
        // Older WebViews: no options object.
      }
    }, 350);
  };
  document.addEventListener("focusin", onFocusIn);

  return () => {
    window.removeEventListener("safeAreaChanged", onSafeAreaChanged);
    document.removeEventListener("focusin", onFocusIn);
    delete root.dataset.shell;
    root.classList.remove(KEYBOARD_OPEN_CLASS);
    setVolumeKeyPaging(null);
    delete shellWindow.__jmConsumeBack;
    delete shellWindow.__jmVolumeKey;
    delete shellWindow.__jmNetworkChanged;
    delete shellWindow.__jmAppResumed;
    setKeepScreenOn(false);
    setImmersive(false);
  };
}
