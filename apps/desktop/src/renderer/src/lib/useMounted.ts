import { useEffect, useRef, type RefObject } from "react";

/**
 * True while the component is on screen. Work can outlive the dialog that
 * started it: check this before `onClose`, which would close whichever dialog
 * is open by then, and before an inline error, which nobody would see.
 */
export function useMounted(): RefObject<boolean> {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
}
