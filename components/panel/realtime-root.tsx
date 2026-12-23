"use client";

import type { ReactNode } from "react";

// Live updates are local polling now (components/panel/sealed.ts); no provider needed.
export function RealtimeRoot({ children }: { children: ReactNode }) {
  return children;
}
