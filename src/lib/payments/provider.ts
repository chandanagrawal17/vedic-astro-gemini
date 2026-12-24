import type { SupabaseClient } from "@supabase/supabase-js";
import { readCleanEnv } from "@/lib/env";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";
import { PaymentMode, UnlockSource, UnlockTier } from "@/lib/types/blueprint";

export type BetaUnlockMode = "instant" | "code_required";

export interface UnlockBlueprintOptions {
  unlockTier?: UnlockTier;
  forecastSubscriptionActive?: boolean;
}

export interface UnlockBlueprintResult {
  unlocked: boolean;
  chartId: string;
  unlockSource: UnlockSource;
  unlockedAt: string;
  alreadyUnlocked: boolean;
}

export interface PaymentProvider {
  readonly providerName: string;
  unlockBlueprint(
    chartId: string,
    source: UnlockSource,
    options?: UnlockBlueprintOptions
  ): Promise<UnlockBlueprintResult>;
}

export function isForecastTier(tier?: UnlockTier | null): boolean {
  return tier === "annual_39" || tier === "forecast_monthly_599";
}

export function getPaymentMode(): PaymentMode {
  const configured = readCleanEnv("PAYMENT_MODE").toLowerCase();
  return configured === "stripe" ? "stripe" : "beta";
}

export function getBetaUnlockMode(): BetaUnlockMode {
  const mode = readCleanEnv("BETA_UNLOCK_MODE").toLowerCase();
  return mode === "code_required" ? "code_required" : "instant";
}

export function verifyBetaInviteCode(submittedCode?: string | null): boolean {
  const expected = readCleanEnv("BETA_INVITE_CODE");
  if (!expected) return false;
  const candidate = (submittedCode ?? "").trim();
  if (!candidate || candidate.length !== expected.length) return false;

  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ candidate.charCodeAt(i);
  }
  return diff === 0;
}

export class BetaUnlockProvider implements PaymentProvider {
  public readonly providerName = "beta";

  constructor(
    private readonly admin: Pick<SupabaseClient, "from"> = getSupabaseAdminClient()
  ) {}

  async unlockBlueprint(
    chartId: string,
    source: UnlockSource,
    options?: UnlockBlueprintOptions
  ): Promise<UnlockBlueprintResult> {
    const { data: existing, error: findErr } = await this.admin
      .from("blueprints")
      .select(
        "id, is_paid, unlock_source, unlocked_at, unlock_tier, forecast_subscription_active"
      )
      .eq("chart_id", chartId)
      .maybeSingle<{
        id: string;
        is_paid: boolean;
        unlock_source: UnlockSource | null;
        unlocked_at: string | null;
        unlock_tier: UnlockTier | null;
        forecast_subscription_active?: boolean | null;
      }>();

    if (findErr) {
      throw new Error(findErr.message || "Failed to look up Blueprint.");
    }
    if (!existing) {
      throw new Error("Blueprint not found for this chart.");
    }

    const desiredTier: UnlockTier =
      existing.unlock_tier ?? options?.unlockTier ?? "one_time_999";
    const desiredForecastActive =
      Boolean(existing.forecast_subscription_active) ||
      Boolean(options?.forecastSubscriptionActive) ||
      isForecastTier(options?.unlockTier ?? existing.unlock_tier);

    if (
      existing.is_paid &&
      existing.unlocked_at &&
      (!desiredForecastActive || Boolean(existing.forecast_subscription_active))
    ) {
      return {
        unlocked: true,
        chartId,
        unlockSource: existing.unlock_source ?? source,
        unlockedAt: existing.unlocked_at,
        alreadyUnlocked: true,
      };
    }

    const nowIso = new Date().toISOString();
    const { data: updated, error: updateErr } = await this.admin
      .from("blueprints")
      .update({
        is_paid: true,
        unlock_source: existing.unlock_source ?? source,
        unlocked_at: existing.unlocked_at ?? nowIso,
        unlock_tier: desiredTier,
        forecast_subscription_active: desiredForecastActive,
      })
      .eq("id", existing.id)
      .select("chart_id, is_paid, unlock_source, unlocked_at")
      .single<{
        chart_id: string;
        is_paid: boolean;
        unlock_source: UnlockSource;
        unlocked_at: string;
      }>();

    if (updateErr || !updated) {
      throw new Error(updateErr?.message || "Failed to unlock Blueprint.");
    }

    return {
      unlocked: Boolean(updated.is_paid),
      chartId: updated.chart_id,
      unlockSource: updated.unlock_source,
      unlockedAt: updated.unlocked_at,
      alreadyUnlocked: Boolean(existing.is_paid && existing.unlocked_at),
    };
  }
}

export function getPaymentProvider(
  admin: Pick<SupabaseClient, "from"> = getSupabaseAdminClient()
): PaymentProvider {
  return new BetaUnlockProvider(admin);
}
