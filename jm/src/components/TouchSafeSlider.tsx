import { useRef, type PointerEvent } from "react";

type TouchSafeSliderProps = {
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (next: number) => void;
  disabled?: boolean;
  ariaLabel: string;
  ariaValueText?: string;
  className?: string;
};

type Gesture = {
  pointerId: number;
  startX: number;
  startY: number;
  state: "pending" | "dragging" | "aborted";
};

function decimalPlaces(value: number) {
  const [mantissa, exponent = "0"] = String(value).split("e");
  return Math.max(0, (mantissa.split(".")[1]?.length ?? 0) - Number(exponent));
}

export default function TouchSafeSlider({
  value,
  min,
  max,
  step,
  onChange,
  disabled = false,
  ariaLabel,
  ariaValueText,
  className = "",
}: TouchSafeSliderProps) {
  const gestureRef = useRef<Gesture | null>(null);
  const fraction = max > min ? (value - min) / (max - min) : 0;
  const progress = `${Math.min(1, Math.max(0, fraction)) * 100}%`;

  const scale = 10 ** Math.max(decimalPlaces(min), decimalPlaces(max), decimalPlaces(step));
  const minUnits = Math.round(min * scale);
  const maxUnits = Math.round(max * scale);
  const stepUnits = Math.round(step * scale);

  function changeValue(next: number) {
    if (!disabled && next !== value) onChange(next);
  }

  function changeByStep(direction: -1 | 1) {
    const index = (Math.round(value * scale) - minUnits) / stepUnits;
    const nextIndex = direction === 1 ? Math.floor(index) + 1 : Math.ceil(index) - 1;
    const nextUnits = minUnits + nextIndex * stepUnits;
    changeValue(Math.min(maxUnits, Math.max(minUnits, nextUnits)) / scale);
  }

  function updateFromPointer(event: PointerEvent<HTMLDivElement>) {
    const { left, width } = event.currentTarget.getBoundingClientRect();
    if (width <= 0) return;
    const position = Math.min(1, Math.max(0, (event.clientX - left) / width));
    const rawUnits = minUnits + position * (maxUnits - minUnits);
    const stepIndex = Math.round((rawUnits - minUnits) / stepUnits);
    const steppedUnits = Math.min(maxUnits, minUnits + stepIndex * stepUnits);
    // Keep a partial final step reachable, such as 0.34 to 0.35 for warmth.
    const nextUnits = maxUnits - rawUnits <= Math.abs(steppedUnits - rawUnits)
      ? maxUnits
      : steppedUnits;
    changeValue(nextUnits / scale);
  }

  function clearGesture(event: PointerEvent<HTMLDivElement>) {
    if (gestureRef.current?.pointerId === event.pointerId) gestureRef.current = null;
  }

  return (
    <div
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={ariaLabel}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      aria-valuetext={ariaValueText}
      aria-disabled={disabled}
      className={`relative flex h-7 w-full cursor-pointer select-none items-center rounded-md focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent aria-disabled:cursor-default ${className}`}
      style={{ touchAction: "pan-y" }}
      onKeyDown={(event) => {
        if (disabled) return;
        switch (event.key) {
          case "ArrowLeft":
            changeByStep(-1);
            break;
          case "ArrowRight":
            changeByStep(1);
            break;
          case "Home":
            changeValue(min);
            break;
          case "End":
            changeValue(max);
            break;
          default:
            return;
        }
        event.preventDefault();
      }}
      onPointerDown={(event) => {
        if (disabled || event.button !== 0 || gestureRef.current) return;
        const touch = event.pointerType === "touch";
        gestureRef.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          state: touch ? "pending" : "dragging",
        };
        if (!touch) {
          event.currentTarget.setPointerCapture(event.pointerId);
          updateFromPointer(event);
        }
      }}
      onPointerMove={(event) => {
        const gesture = gestureRef.current;
        if (disabled || gesture?.pointerId !== event.pointerId || gesture.state === "aborted") return;

        if (gesture.state === "pending") {
          const dx = Math.abs(event.clientX - gesture.startX);
          const dy = Math.abs(event.clientY - gesture.startY);
          if (dy > 6 && dy >= dx) {
            gesture.state = "aborted";
            if (event.currentTarget.hasPointerCapture(event.pointerId)) {
              event.currentTarget.releasePointerCapture(event.pointerId);
            }
            return;
          }
          if (dx <= 10 || dx <= dy * 1.5) return;
          gesture.state = "dragging";
          event.currentTarget.setPointerCapture(event.pointerId);
        }

        updateFromPointer(event);
      }}
      onPointerUp={clearGesture}
      onPointerCancel={clearGesture}
      onLostPointerCapture={clearGesture}
    >
      <div className="pointer-events-none h-1.5 w-full overflow-hidden rounded-full bg-zinc-300">
        <div className="h-full rounded-full bg-accent" style={{ width: progress }} />
      </div>
      <div
        className="pointer-events-none absolute h-4 w-4 -translate-x-1/2 rounded-full border-2 border-surface bg-accent shadow-sm"
        style={{ left: progress }}
      />
    </div>
  );
}
