"use client";

import { useEffect } from "react";
import { initPostHogClient } from "@/lib/analytics/posthog";

export function PostHogProvider({ children }: { children: React.ReactNode }) {
  useEffect(() => {
    initPostHogClient();
  }, []);

  return <>{children}</>;
}
