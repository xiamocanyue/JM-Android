import { useEffect, useRef, type MouseEvent, type PointerEvent } from "react";

type LongPressOptions = {
  delayMs?: number;
  enableContextMenu?: boolean;
  disabled?: boolean;
};

const MOVE_TOLERANCE = 12;

export function useLongPress(
  onLongPress: () => void,
  { delayMs = 450, enableContextMenu = true, disabled = false }: LongPressOptions = {},
) {
  const callbackRef = useRef(onLongPress);
  const pressRef = useRef<{ id: number; x: number; y: number; timer: number } | null>(null);
  const suppressClickRef = useRef(false);

  useEffect(() => {
    callbackRef.current = onLongPress;
  }, [onLongPress]);

  function cancelPress() {
    if (!pressRef.current) return;
    window.clearTimeout(pressRef.current.timer);
    pressRef.current = null;
  }

  useEffect(() => cancelPress, [disabled, delayMs]);

  function trigger() {
    suppressClickRef.current = true;
    try {
      navigator.vibrate?.(15);
    } catch {
      // Haptics are optional in the WebView.
    }
    callbackRef.current();
  }

  return {
    onPointerDown(event: PointerEvent<HTMLElement>) {
      if (!event.isPrimary) {
        cancelPress();
        return;
      }
      cancelPress();
      suppressClickRef.current = false;
      if (disabled || event.button !== 0 || event.pointerType === "mouse") return;

      pressRef.current = {
        id: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        timer: window.setTimeout(() => {
          pressRef.current = null;
          trigger();
        }, delayMs),
      };
    },
    onPointerMove(event: PointerEvent<HTMLElement>) {
      const press = pressRef.current;
      if (
        press?.id === event.pointerId &&
        Math.hypot(event.clientX - press.x, event.clientY - press.y) > MOVE_TOLERANCE
      ) {
        cancelPress();
      }
    },
    onPointerUp: cancelPress,
    onPointerCancel: cancelPress,
    onPointerLeave: cancelPress,
    onContextMenu(event: MouseEvent<HTMLElement>) {
      if (disabled || !enableContextMenu) return;
      event.preventDefault();
      // Touch browsers may dispatch a native context menu during the same hold.
      if ("pointerType" in event.nativeEvent && event.nativeEvent.pointerType === "touch") return;
      if (pressRef.current || suppressClickRef.current) return;
      trigger();
    },
    onClickCapture(event: MouseEvent<HTMLElement>) {
      if (!suppressClickRef.current || event.detail === 0) return;
      suppressClickRef.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
  };
}
