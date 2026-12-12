import type { ReactElement } from "react";

/**
 * A half-filled circle for a total that is only partly known: Contributions
 * marks an org or repository whose PRs are not all line-counted yet.
 *
 * It replaces `◐` U+25D0, which is in neither bundled face.
 */
export function PartialGlyph({ size = 10 }: { size?: number }): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      aria-hidden="true"
    >
      <circle cx="6" cy="6" r="4.8" />
      <path d="M6 1.2a4.8 4.8 0 0 0 0 9.6Z" fill="currentColor" stroke="none" />
    </svg>
  );
}
