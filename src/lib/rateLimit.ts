import { NextRequest, NextResponse } from "next/server";
import { readCleanEnv } from "@/lib/env";

interface BucketEntry {
  timestamps: number[];
}

declare global {
  var __pbRateLimitBuckets: Map<string, BucketEntry> | undefined;
}

function getBuckets(): Map<string, BucketEntry> {
  if (!globalThis.__pbRateLimitBuckets) {
    globalThis.__pbRateLimitBuckets = new Map<string, BucketEntry>();
  }
  return globalThis.__pbRateLimitBuckets;
}

export function resetRateLimiter(): void {
  getBuckets().clear();
}

export function getClientIp(req: NextRequest): string {
  const xff = req.headers.get("x-forwarded-for");
  if (xff) {
    const first = xff.split(",")[0]?.trim();
    if (first) return first;
  }
  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  return "127.0.0.1";
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
  limit: number;
  store?: "memory" | "upstash_redis";
}

export function checkRateLimit(
  key: string,
  limit: number,
  windowMs: number,
  now = Date.now()
): RateLimitResult {
  const buckets = getBuckets();
  const windowStart = now - windowMs;
  const entry = buckets.get(key) ?? { timestamps: [] };
  const recent = entry.timestamps.filter((ts) => ts > windowStart);

  if (recent.length >= limit) {
    const oldest = recent[0] ?? now;
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((oldest + windowMs - now) / 1000)
    );
    buckets.set(key, { timestamps: recent });
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds,
      limit,
      store: "memory",
    };
  }

  recent.push(now);
  buckets.set(key, { timestamps: recent });

  if (buckets.size > 2000) {
    for (const [k, v] of buckets.entries()) {
      if (v.timestamps.every((ts) => ts <= windowStart)) {
        buckets.delete(k);
      }
    }
  }

  return {
    allowed: true,
    remaining: Math.max(0, limit - recent.length),
    retryAfterSeconds: 0,
    limit,
    store: "memory",
  };
}

/**
 * Distributed sliding-window rate limiter using Upstash Redis REST when
 * UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN are configured,
 * falling back seamlessly to the local in-memory bucket store otherwise.
 */
export async function checkRateLimitAsync(
  key: string,
  limit: number,
  windowMs: number,
  options?: {
    now?: number;
    fetchFn?: typeof fetch;
    redisUrl?: string;
    redisToken?: string;
  }
): Promise<RateLimitResult> {
  const redisUrl = (
    options?.redisUrl ?? readCleanEnv("UPSTASH_REDIS_REST_URL")
  ).replace(/\/+$/, "");
  const redisToken =
    options?.redisToken ?? readCleanEnv("UPSTASH_REDIS_REST_TOKEN");

  if (!redisUrl || !redisToken) {
    return checkRateLimit(key, limit, windowMs, options?.now);
  }

  const now = options?.now ?? Date.now();
  const windowStart = now - windowMs;
  const member = `${now}-${Math.random().toString(36).slice(2, 10)}`;
  const redisKey = `pb:rl:${key}`;
  const fetchFn = options?.fetchFn ?? fetch;

  try {
    const res = await fetchFn(`${redisUrl}/pipeline`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${redisToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify([
        ["ZREMRANGEBYSCORE", redisKey, 0, windowStart],
        ["ZADD", redisKey, now, member],
        ["ZCARD", redisKey],
        ["PEXPIRE", redisKey, windowMs],
      ]),
    });

    if (!res.ok) {
      throw new Error(`Upstash Redis HTTP ${res.status}`);
    }

    const pipeline = (await res.json()) as Array<{ result?: unknown }>;
    const count = Number(pipeline?.[2]?.result ?? 0);

    if (count > limit) {
      // Remove the rejected probe member so failed bursts don't extend the window
      await fetchFn(`${redisUrl}/pipeline`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${redisToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify([["ZREM", redisKey, member]]),
      }).catch(() => {
        // Non-blocking cleanup
      });

      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil(windowMs / 1000)),
        limit,
        store: "upstash_redis",
      };
    }

    return {
      allowed: true,
      remaining: Math.max(0, limit - count),
      retryAfterSeconds: 0,
      limit,
      store: "upstash_redis",
    };
  } catch (err) {
    console.warn(
      "[rateLimit] Distributed store unavailable; falling back to local memory:",
      err instanceof Error ? err.message : err
    );
    return checkRateLimit(key, limit, windowMs, now);
  }
}

function buildRateLimitedResponse(result: RateLimitResult): NextResponse {
  return NextResponse.json(
    {
      error: `Too many requests. Please wait ${result.retryAfterSeconds}s and try again.`,
      retryAfterSeconds: result.retryAfterSeconds,
    },
    {
      status: 429,
      headers: {
        "Retry-After": String(result.retryAfterSeconds),
      },
    }
  );
}

export function enforceRateLimit(
  req: NextRequest,
  options: {
    namespace: string;
    limit: number;
    windowMs: number;
  }
): NextResponse | null {
  const ip = getClientIp(req);
  const key = `${options.namespace}:${ip}`;
  const result = checkRateLimit(key, options.limit, options.windowMs);

  if (result.allowed) {
    return null;
  }

  return buildRateLimitedResponse(result);
}

export async function enforceRateLimitAsync(
  req: NextRequest,
  options: {
    namespace: string;
    limit: number;
    windowMs: number;
  }
): Promise<NextResponse | null> {
  const ip = getClientIp(req);
  const key = `${options.namespace}:${ip}`;
  const result = await checkRateLimitAsync(key, options.limit, options.windowMs);

  if (result.allowed) {
    return null;
  }

  return buildRateLimitedResponse(result);
}
