import {
  useCallback,
  useEffect,
  useEffectEvent,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { Slot } from "@radix-ui/react-slot";
import { DropdownMenu, DropdownMenuContent } from "./dropdown-menu";
import {
  LONG_PRESS_TARGET_STYLE,
  useLongPressReleaseSuppression,
  useTouchLongPress,
} from "./touch-long-press.js";

interface CompactLongPressMenuProps {
  children: ReactNode;
  disabled?: boolean;
  dragging?: boolean;
  items: ReactNode;
  label: string;
  onOpenChange?: (open: boolean) => void;
}

export function CompactLongPressMenu({
  children,
  disabled = false,
  dragging = false,
  items,
  label,
  onOpenChange,
}: CompactLongPressMenuProps) {
  const [open, setOpen] = useState(false);
  const [hasOpened, setHasOpened] = useState(false);
  const releaseSuppression = useLongPressReleaseSuppression();

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen && dragging) return;
      setOpen(nextOpen);
      onOpenChange?.(nextOpen);
    },
    [dragging, onOpenChange],
  );

  const [closedForDrag, setClosedForDrag] = useState(false);
  if (dragging && open) {
    setOpen(false);
    setClosedForDrag(true);
  }
  if (!dragging && closedForDrag) {
    setClosedForDrag(false);
  }
  const notifyClosedForDrag = useEffectEvent(() => {
    onOpenChange?.(false);
  });
  useEffect(() => {
    if (closedForDrag) notifyClosedForDrag();
  }, [closedForDrag]);

  const openMenu = useCallback(() => {
    setHasOpened(true);
    handleOpenChange(true);
  }, [handleOpenChange]);

  const longPress = useTouchLongPress({
    disabled: disabled || dragging,
    onLongPress: () => {
      releaseSuppression.arm();
      openMenu();
    },
  });

  useEffect(() => {
    if (disabled || dragging) {
      releaseSuppression.clear();
    }
  }, [disabled, dragging, releaseSuppression]);

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      releaseSuppression.clear();
      longPress.handlePointerDown(event);
    },
    [longPress, releaseSuppression],
  );

  const handleContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      if (dragging) {
        event.preventDefault();
        return;
      }
      if (disabled || event.defaultPrevented) {
        return;
      }
      event.preventDefault();
      if (longPress.hasActivePress()) {
        releaseSuppression.arm();
      }
      longPress.clearPress();
      openMenu();
    },
    [disabled, dragging, longPress, openMenu, releaseSuppression],
  );

  return (
    <>
      <Slot
        style={LONG_PRESS_TARGET_STYLE}
        onPointerDown={handlePointerDown}
        onPointerMove={longPress.handlePointerMove}
        onPointerUp={longPress.handlePointerEnd}
        onPointerCancel={longPress.handlePointerEnd}
        onContextMenu={handleContextMenu}
        onClickCapture={releaseSuppression.handleClickCapture}
        onKeyDownCapture={releaseSuppression.clear}
      >
        {children}
      </Slot>
      {hasOpened ? (
        <DropdownMenu open={open} onOpenChange={handleOpenChange}>
          <DropdownMenuContent
            mobileTitle={label}
            aria-label={label}
            onPointerDownCapture={releaseSuppression.clear}
            onClickCapture={releaseSuppression.handleClickCapture}
            onKeyDownCapture={releaseSuppression.clear}
          >
            {items}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </>
  );
}
