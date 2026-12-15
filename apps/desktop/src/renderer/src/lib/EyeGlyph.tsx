import type { ReactElement } from "react";

/**
 * The refs browser's Watch mark — Lucide `eye`. Open (outline) when the branch
 * is not watched; `filled` paints the iris so the on state reads without
 * relying on colour alone, as the pin's filled star does.
 */
export function EyeGlyph({
  size = 12,
  filled = false
}: {
  size?: number;
  filled?: boolean;
}): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2.06 12.35a1 1 0 0 1 0-.7 10.75 10.75 0 0 1 19.88 0 1 1 0 0 1 0 .7 10.75 10.75 0 0 1-19.88 0" />
      <circle cx="12" cy="12" r="3" fill={filled ? "currentColor" : "none"} />
    </svg>
  );
}
