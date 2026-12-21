import {
  useCallback,
  useEffect,
  useRef,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";

export const LONG_PRESS_MS = 700;
export const LONG_PRESS_MOVE_SLOP_PX = 10;
export const FLING_STOP_WINDOW_MS = 100;

export const LONG_PRESS_TARGET_STYLE: CSSProperties = {
  WebkitTouchCallout: "none",
};

const CLAIMED_PRESS_EVENT_KEY = Symbol.for(
  "bb.compactLongPressMenu.claimedPressEvent",
);

function isClaimedPressEvent(event: Event): boolean {
  return Reflect.get(event, CLAIMED_PRESS_EVENT_KEY) === true;
}

function claimPressEvent(event: Event): void {
  Reflect.set(event, CLAIMED_PRESS_EVENT_KEY, true);
}

const lastScrollTimeStamps = new WeakMap<EventTarget, number>();
const scrollTrackedDocuments = new WeakSet<Document>();

function trackScrolls(ownerDocument: Document): void {
  if (scrollTrackedDocuments.has(ownerDocument)) return;
  scrollTrackedDocuments.add(ownerDocument);
  ownerDocument.addEventListener(
    "scroll",
    (event) => {
      if (event.target !== null) {
        lastScrollTimeStamps.set(event.target, event.timeStamp);
      }
    },
    { capture: true, passive: true },
  );
}

function lastScrollUnder(element: Element): number {
  let latest = lastScrollTimeStamps.get(element.ownerDocument) ?? -Infinity;
  for (
    let scroller: Element | null = element;
    scroller !== null;
    scroller = scroller.parentElement
  ) {
    latest = Math.max(latest, lastScrollTimeStamps.get(scroller) ?? -Infinity);
  }
  return latest;
}

export interface TouchLongPressPoint {
  clientX: number;
  clientY: number;
  target: EventTarget | null;
  currentTarget: Element;
}

interface UseTouchLongPressOptions {
  disabled?: boolean;
  onLongPress: (point: TouchLongPressPoint) => void;
}

export function useTouchLongPress({
  disabled = false,
  onLongPress,
}: UseTouchLongPressOptions) {
  const timerRef = useRef<number | null>(null);
  const pressRef = useRef<{
    pointerId: number;
    x: number;
    y: number;
    target: EventTarget | null;
    currentTarget: Element;
    timeStamp: number;
  } | null>(null);
  const onLongPressRef = useRef(onLongPress);
  useEffect(() => {
    onLongPressRef.current = onLongPress;
  }, [onLongPress]);

  const clearPress = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    pressRef.current = null;
  }, []);

  useEffect(() => clearPress, [clearPress]);

  useEffect(() => {
    trackScrolls(document);
  }, []);

  useEffect(() => {
    if (disabled) {
      clearPress();
    }
  }, [clearPress, disabled]);

  const hasActivePress = useCallback(() => pressRef.current !== null, []);

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (disabled) {
        return;
      }
      if (event.pointerType !== "touch" && event.pointerType !== "pen") {
        return;
      }
      if (!event.isPrimary) {
        return;
      }
      if (isClaimedPressEvent(event.nativeEvent)) {
        return;
      }
      claimPressEvent(event.nativeEvent);
      clearPress();
      const currentTarget = event.currentTarget;
      if (
        event.timeStamp - lastScrollUnder(currentTarget) <
        FLING_STOP_WINDOW_MS
      ) {
        return;
      }
      pressRef.current = {
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        target: event.target,
        currentTarget,
        timeStamp: event.timeStamp,
      };
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        const press = pressRef.current;
        if (press === null) {
          return;
        }
        pressRef.current = null;
        if (
          !press.currentTarget.isConnected ||
          lastScrollUnder(press.currentTarget) >= press.timeStamp
        ) {
          return;
        }
        onLongPressRef.current({
          clientX: press.x,
          clientY: press.y,
          target: press.target,
          currentTarget: press.currentTarget,
        });
      }, LONG_PRESS_MS);
    },
    [clearPress, disabled],
  );

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const press = pressRef.current;
      if (press === null || press.pointerId !== event.pointerId) {
        return;
      }
      if (
        Math.abs(event.clientX - press.x) > LONG_PRESS_MOVE_SLOP_PX ||
        Math.abs(event.clientY - press.y) > LONG_PRESS_MOVE_SLOP_PX
      ) {
        clearPress();
      }
    },
    [clearPress],
  );

  const handlePointerEnd = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (pressRef.current?.pointerId === event.pointerId) {
        clearPress();
      }
    },
    [clearPress],
  );

  return {
    clearPress,
    hasActivePress,
    handlePointerDown,
    handlePointerMove,
    handlePointerEnd,
  };
}

export function useLongPressReleaseSuppression() {
  const suppressRef = useRef(false);
  const cleanupRef = useRef<(() => void) | null>(null);

  const clear = useCallback(() => {
    suppressRef.current = false;
    const cleanup = cleanupRef.current;
    if (cleanup !== null) {
      cleanupRef.current = null;
      cleanup();
    }
  }, []);

  const arm = useCallback(() => {
    suppressRef.current = true;
    if (cleanupRef.current !== null) {
      return;
    }
    const handleTouchEnd = (event: TouchEvent) => {
      if (!suppressRef.current) {
        return;
      }
      if (event.cancelable) {
        event.preventDefault();
      }
    };
    const handleMouseDown = (event: MouseEvent) => {
      if (!suppressRef.current) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
    };
    const handleClick = (event: MouseEvent) => {
      if (!suppressRef.current) {
        return;
      }
      clear();
      event.preventDefault();
      event.stopPropagation();
    };
    const handleNextInteraction = () => {
      clear();
    };
    document.addEventListener("touchend", handleTouchEnd, {
      capture: true,
      passive: false,
    });
    document.addEventListener("mousedown", handleMouseDown, true);
    document.addEventListener("click", handleClick, true);
    document.addEventListener("pointerdown", handleNextInteraction, true);
    document.addEventListener("keydown", handleNextInteraction, true);
    cleanupRef.current = () => {
      document.removeEventListener("touchend", handleTouchEnd, true);
      document.removeEventListener("mousedown", handleMouseDown, true);
      document.removeEventListener("click", handleClick, true);
      document.removeEventListener("pointerdown", handleNextInteraction, true);
      document.removeEventListener("keydown", handleNextInteraction, true);
    };
  }, [clear]);

  useEffect(() => clear, [clear]);

  const isSuppressing = useCallback(() => suppressRef.current, []);

  const handleClickCapture = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      if (!suppressRef.current) {
        return;
      }
      clear();
      event.preventDefault();
      event.stopPropagation();
    },
    [clear],
  );

  return {
    arm,
    clear,
    isSuppressing,
    handleClickCapture,
  };
}
