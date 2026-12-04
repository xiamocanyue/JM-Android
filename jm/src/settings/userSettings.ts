const KEY_WHEEL_MULTIPLIER = "jm_read_wheel_multiplier";
const KEY_READ_IMG_SCALE = "jm_read_image_scale";
const KEY_READ_MAX_CONCURRENCY = "jm_read_max_concurrency";
const KEY_CONTINUOUS_READING = "jm_continuous_reading";
const KEY_READ_VOLUME_KEYS = "jm_read_volume_keys";
const KEY_READ_IMMERSIVE = "jm_read_immersive";
const KEY_NIGHT_FILTER = "jm_read_night_filter";

export const NIGHT_FILTER_BRIGHTNESS = { min: 0.5, max: 1, step: 0.02 };
export const NIGHT_FILTER_WARMTH = { min: 0, max: 0.35, step: 0.02 };

const DEFAULT_NIGHT_FILTER = {
  nightFilterEnabled: true,
  nightFilterBrightness: 0.78,
  nightFilterWarmth: 0.08,
};

function normalizeNightFilter(settings: Partial<typeof DEFAULT_NIGHT_FILTER>) {
  const { nightFilterEnabled, nightFilterBrightness, nightFilterWarmth } = settings;
  return {
    nightFilterEnabled:
      typeof nightFilterEnabled === "boolean"
        ? nightFilterEnabled
        : DEFAULT_NIGHT_FILTER.nightFilterEnabled,
    nightFilterBrightness: clampFilterValue(
      nightFilterBrightness,
      NIGHT_FILTER_BRIGHTNESS,
      DEFAULT_NIGHT_FILTER.nightFilterBrightness,
    ),
    nightFilterWarmth: clampFilterValue(
      nightFilterWarmth,
      NIGHT_FILTER_WARMTH,
      DEFAULT_NIGHT_FILTER.nightFilterWarmth,
    ),
  };
}

function clampFilterValue(
  value: number | undefined,
  range: { min: number; max: number },
  fallback: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(range.max, Math.max(range.min, value));
}

export function getNightFilterSettings() {
  try {
    return normalizeNightFilter(JSON.parse(localStorage.getItem(KEY_NIGHT_FILTER) ?? "{}") ?? {});
  } catch {
    return DEFAULT_NIGHT_FILTER;
  }
}

export function setNightFilterSettings(settings: Partial<typeof DEFAULT_NIGHT_FILTER>) {
  const next = normalizeNightFilter({ ...getNightFilterSettings(), ...settings });
  try {
    localStorage.setItem(KEY_NIGHT_FILTER, JSON.stringify(next));
  } catch {
    // ignore
  }
  window.dispatchEvent(new Event("jm:settings"));
}

export const DEFAULT_WHEEL_MULTIPLIER = 2.2;
export const MIN_WHEEL_MULTIPLIER = 1;
export const MAX_WHEEL_MULTIPLIER = 6;

export const DEFAULT_READ_IMG_SCALE = 1;
export const MIN_READ_IMG_SCALE = 0.3;
export const MAX_READ_IMG_SCALE = 1;

export const DEFAULT_READ_MAX_CONCURRENCY = 4;
export const MIN_READ_MAX_CONCURRENCY = 1;
export const MAX_READ_MAX_CONCURRENCY = 8;

export const DEFAULT_CONTINUOUS_READING = false;

/**
 * Volume rocker as a page turn. Off by default: while reading, most people
 * expect the rocker to keep controlling the volume, so this is an explicit
 * choice rather than a surprise.
 */
export const DEFAULT_READ_VOLUME_KEYS = false;

/**
 * Immersive reading: hide the Android status/navigation bars while a chapter is
 * open (an edge swipe brings them back). On by default — a reader wants the
 * whole panel — but kept switchable for people who would rather keep the bars.
 */
export const DEFAULT_READ_IMMERSIVE = true;

export function getReadWheelMultiplier(): number {
  try {
    const raw = localStorage.getItem(KEY_WHEEL_MULTIPLIER);
    if (!raw) return DEFAULT_WHEEL_MULTIPLIER;
    const n = Number(raw);
    if (!Number.isFinite(n)) return DEFAULT_WHEEL_MULTIPLIER;
    return Math.min(MAX_WHEEL_MULTIPLIER, Math.max(MIN_WHEEL_MULTIPLIER, n));
  } catch {
    return DEFAULT_WHEEL_MULTIPLIER;
  }
}

export function getReadImageScale(): number {
  try {
    const raw = localStorage.getItem(KEY_READ_IMG_SCALE);
    if (!raw) return DEFAULT_READ_IMG_SCALE;
    const n = Number(raw);
    if (!Number.isFinite(n)) return DEFAULT_READ_IMG_SCALE;
    return Math.min(MAX_READ_IMG_SCALE, Math.max(MIN_READ_IMG_SCALE, n));
  } catch {
    return DEFAULT_READ_IMG_SCALE;
  }
}

export function getReadMaxConcurrency(): number {
  try {
    const raw = localStorage.getItem(KEY_READ_MAX_CONCURRENCY);
    if (!raw) return DEFAULT_READ_MAX_CONCURRENCY;
    const n = Number(raw);
    if (!Number.isFinite(n)) return DEFAULT_READ_MAX_CONCURRENCY;
    return Math.min(MAX_READ_MAX_CONCURRENCY, Math.max(MIN_READ_MAX_CONCURRENCY, Math.round(n)));
  } catch {
    return DEFAULT_READ_MAX_CONCURRENCY;
  }
}

export function getContinuousReading(): boolean {
  try {
    return localStorage.getItem(KEY_CONTINUOUS_READING) === "1";
  } catch {
    return DEFAULT_CONTINUOUS_READING;
  }
}

export function getReadVolumeKeys(): boolean {
  try {
    return localStorage.getItem(KEY_READ_VOLUME_KEYS) === "1";
  } catch {
    return DEFAULT_READ_VOLUME_KEYS;
  }
}

export function getReadImmersive(): boolean {
  try {
    const raw = localStorage.getItem(KEY_READ_IMMERSIVE);
    return raw === null ? DEFAULT_READ_IMMERSIVE : raw === "1";
  } catch {
    return DEFAULT_READ_IMMERSIVE;
  }
}

export function setReadWheelMultiplier(v: number) {
  const n = Math.min(MAX_WHEEL_MULTIPLIER, Math.max(MIN_WHEEL_MULTIPLIER, v));
  try {
    localStorage.setItem(KEY_WHEEL_MULTIPLIER, String(n));
  } catch {
    // ignore
  }
  window.dispatchEvent(new Event("jm:settings"));
}

export function setReadImageScale(v: number) {
  const n = Math.min(MAX_READ_IMG_SCALE, Math.max(MIN_READ_IMG_SCALE, v));
  try {
    localStorage.setItem(KEY_READ_IMG_SCALE, String(n));
  } catch {
    // ignore
  }
  window.dispatchEvent(new Event("jm:settings"));
}

export function setReadMaxConcurrency(v: number) {
  const n = Math.min(MAX_READ_MAX_CONCURRENCY, Math.max(MIN_READ_MAX_CONCURRENCY, Math.round(v)));
  try {
    localStorage.setItem(KEY_READ_MAX_CONCURRENCY, String(n));
  } catch {
    // ignore
  }
  window.dispatchEvent(new Event("jm:settings"));
}

export function setContinuousReading(enabled: boolean) {
  try {
    localStorage.setItem(KEY_CONTINUOUS_READING, enabled ? "1" : "0");
  } catch {
    // ignore
  }
  window.dispatchEvent(new Event("jm:settings"));
}

export function setReadVolumeKeys(enabled: boolean) {
  try {
    localStorage.setItem(KEY_READ_VOLUME_KEYS, enabled ? "1" : "0");
  } catch {
    // ignore
  }
  window.dispatchEvent(new Event("jm:settings"));
}

export function setReadImmersive(enabled: boolean) {
  try {
    localStorage.setItem(KEY_READ_IMMERSIVE, enabled ? "1" : "0");
  } catch {
    // ignore
  }
  window.dispatchEvent(new Event("jm:settings"));
}

export function subscribeSettings(cb: () => void) {
  const handler = () => cb();
  window.addEventListener("jm:settings", handler);
  return () => window.removeEventListener("jm:settings", handler);
}
