"use client";

import posthog from "posthog-js";

const BLOCKED_PII_KEYS = new Set([
  "email",
  "firstName",
  "first_name",
  "birthDate",
  "birth_date",
  "dob",
  "birthTime",
  "birth_time",
  "tob",
  "birthCity",
  "birth_city",
  "birthLat",
  "birthLon",
  "lat",
  "lon",
]);

let posthogInitialized = false;

export function initPostHogClient(): boolean {
  if (typeof window === "undefined") return false;
  if (posthogInitialized) return true;

  const key = process.env.NEXT_PUBLIC_POSTHOG_KEY?.trim();
  if (!key) return false;

  const host =
    process.env.NEXT_PUBLIC_POSTHOG_HOST?.trim() || "https://us.i.posthog.com";

  posthog.init(key, {
    api_host: host,
    person_profiles: "identified_only",
    autocapture: false,
    capture_pageview: true,
    capture_pageleave: true,
    mask_all_text: true,
    mask_all_element_attributes: true,
  });

  posthogInitialized = true;
  return true;
}

export function scrubAnalyticsProperties(
  props?: Record<string, unknown>
): Record<string, unknown> {
  if (!props) return {};
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(props)) {
    if (BLOCKED_PII_KEYS.has(key)) continue;
    if (value !== undefined) {
      clean[key] = value;
    }
  }
  return clean;
}

export function capturePostHogEvent(
  eventName: string,
  properties?: Record<string, unknown>
): void {
  if (typeof window === "undefined") return;
  if (!posthogInitialized && !initPostHogClient()) return;

  try {
    posthog.capture(eventName, scrubAnalyticsProperties(properties));
  } catch {
    // Non-blocking analytics
  }
}
