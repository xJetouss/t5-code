import type { SVGProps } from "react";

// T5 Code wordmark, upright.
export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 0 114 56" xmlns="http://www.w3.org/2000/svg">
      <path
        d="M 0 0 H 56 V 12 H 35 V 56 H 21 V 12 H 0 Z M 64 0 H 114 V 12 H 78 V 20 H 98 C 108 20 114 27 114 38 C 114 49 107 56 97 56 H 62 V 44 H 96 C 99 44 100 42 100 38 C 100 34 99 32 96 32 H 64 Z"
        fill="currentColor"
      />
    </svg>
  );
}
