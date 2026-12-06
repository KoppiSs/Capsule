import { useCallback, useLayoutEffect, useState, type RefObject } from "react";

interface UseClampedPopoverOffsetOptions {
  isOpen: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  popoverRef: RefObject<HTMLElement | null>;
  align?: "center" | "right";
  biasX?: number;
  edgeMargin?: number;
}

/**
 * Computes a horizontal pixel adjustment so an anchored popover stays within
 * the viewport's left and right edges (respecting edgeMargin) across wrapped
 * rows and narrow monitors.
 */
export function useClampedPopoverOffset({
  isOpen,
  anchorRef,
  popoverRef,
  align = "center",
  biasX = 0,
  edgeMargin = 12,
}: UseClampedPopoverOffsetOptions): number {
  const [shiftX, setShiftX] = useState(0);

  const recompute = useCallback(() => {
    const anchorEl = anchorRef.current;
    const popoverEl = popoverRef.current;
    if (!isOpen || !anchorEl || !popoverEl) {
      return;
    }

    const anchorRect = anchorEl.getBoundingClientRect();
    const popoverWidth = popoverEl.offsetWidth;
    const viewportWidth = window.innerWidth;

    if (popoverWidth <= 0 || viewportWidth <= 0) {
      return;
    }

    const idealLeft =
      align === "right"
        ? anchorRect.right - popoverWidth + biasX
        : anchorRect.left + anchorRect.width / 2 - popoverWidth / 2 + biasX;

    const minLeft = edgeMargin;
    const maxLeft = Math.max(
      minLeft,
      viewportWidth - edgeMargin - popoverWidth,
    );
    const clampedLeft = Math.min(maxLeft, Math.max(minLeft, idealLeft));
    const nextShiftX = Math.round(clampedLeft - idealLeft);

    setShiftX((prev) => (prev === nextShiftX ? prev : nextShiftX));
  }, [align, anchorRef, biasX, edgeMargin, isOpen, popoverRef]);

  useLayoutEffect(() => {
    if (!isOpen) {
      return;
    }

    recompute();

    const observer = new ResizeObserver(() => {
      recompute();
    });
    if (anchorRef.current) {
      observer.observe(anchorRef.current);
      if (anchorRef.current.parentElement) {
        observer.observe(anchorRef.current.parentElement);
      }
    }
    if (popoverRef.current) {
      observer.observe(popoverRef.current);
    }
    window.addEventListener("resize", recompute);

    return () => {
      observer.disconnect();
      window.removeEventListener("resize", recompute);
    };
  }, [anchorRef, isOpen, popoverRef, recompute]);

  return shiftX;
}
