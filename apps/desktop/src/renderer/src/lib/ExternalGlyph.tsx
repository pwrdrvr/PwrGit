import type { ReactElement } from "react";

/**
 * "Opens in your browser": a box with an arrow leaving it. Settings' forge
 * sign-in links and the Clone dialog's open-on-the-forge button draw it.
 */
export function ExternalGlyph({ size = 12 }: { size?: number }): ReactElement {
  return (
    <svg viewBox="0 0 12 12" width={size} height={size} aria-hidden="true">
      <path
        d="M4.5 2.5h-2v7h7v-2M7 2.5h2.5V5M9.5 2.5 5.5 6.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
