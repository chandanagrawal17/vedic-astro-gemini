import type { SupabaseClient } from "@supabase/supabase-js";
import { normalizeRelationshipStatus } from "@/lib/astro/relationshipEngine";
import { AstroPrecisionMode, NormalizedChartJson, toUiPrecisionMode } from "@/lib/astro/types";
import {
  computeContextHash,
  ExistingPaidAccountError,
  isAuthorizedForExistingRecord,
  normalizeEmail,
  normalizeOptionalEmail,
} from "@/lib/cache/blueprintCache";
import { FullBlueprintPayload, HookProofPayload } from "@/lib/llm/blueprintSchema";
import { BlueprintGuardrailError } from "@/lib/llm/guardrails";
import { LlmProvider } from "@/lib/llm/provider";
import {
  synthesizeBlueprint,
  synthesizeRelationshipOnly,
} from "@/lib/llm/synthesizeBlueprint";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";
import {
  BirthWindow,
  CareerMode,
  EntryHook,
  HardResetFeedback,
  HookKey,
  LoveAccuracyFeedback,
  OnboardingInput,
  PaymentMode,
  ReflectionNote,
  RelationshipStatus,
  UnlockSource,
  UnlockTier,
} from "@/lib/types/blueprint";
import { readCleanEnv } from "@/lib/env";
import { logFunnelEvent, normalizeEntryHook } from "@/lib/funnel/events";
import { getPaymentMode, isForecastTier } from "@/lib/payments/provider";

export const MAX_FREE_BIRTH_TIME_REFRESHES = 2;

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class BlueprintServiceError extends Error {
  constructor(
    message: string,
    public readonly statusCode = 500,
    public readonly details?: unknown
  ) {
    super(message);
    this.name = "BlueprintServiceError";
  }
}

export function isDevUnlockPreviewEnabled(): boolean {
  return (
    process.env.NODE_ENV !== "production" &&
    process.env.DEV_UNLOCK_PREVIEW === "true"
  );
}

interface NatalChartDbRow {
  id: string;
  user_id: string | null;
  session_token: string;
  email?: string | null;
  birth_input_hash?: string | null;
  dob: string;
  tob: string | null;
  birth_window: BirthWindow | null;
  precision_mode: AstroPrecisionMode;
  birth_city: string;
  lat: number;
  lon: number;
  tz: number;
  moon_boundary_flag: boolean;
  normalized_chart_json: NormalizedChartJson;
  first_name?: string | null;
  relationship_status?: RelationshipStatus | null;
  career_mode?: CareerMode | null;
  career_field?: string | null;
  created_at: string;
}

interface ProfileDbRow {
  user_id: string;
  email?: string | null;
  first_name: string;
  relationship_status: RelationshipStatus | null;
  career_mode: CareerMode;
  career_field: string | null;
}

interface BlueprintDbRow {
  id: string;
  chart_id: string;
  user_id: string | null;
  session_token: string;
  email?: string | null;
  context_hash?: string | null;
  hook_proof_json: HookProofPayload;
  full_blueprint_json: FullBlueprintPayload;
  accuracy_feedback: HardResetFeedback | null;
  love_accuracy_feedback?: LoveAccuracyFeedback | null;
  confirmed_flashpoint_ids?: string[] | null;
  saved_alternative_lanes?: string[] | null;
  hard_reset_engine_version?: string | null;
  career_hook_engine_version?: string | null;
  relationship_hook_engine_version?: string | null;
  model_version: string | null;
  is_paid: boolean;
  unlock_tier: UnlockTier | null;
  unlock_source?: UnlockSource | null;
  unlocked_at?: string | null;
  unlocked_email_sent_at?: string | null;
  forecast_subscription_active?: boolean | null;
  refresh_count?: number | null;
  entry_hook?: EntryHook | null;
  utm_source?: string | null;
  created_at: string;
}

export interface BlueprintApiResponse {
  blueprintId: string;
  chartId: string;
  sessionId: string;
  sessionToken: string;
  cached: boolean;
  llmCallsMade: number;
  modelVersion: string | null;
  contextHash?: string | null;
  precisionMode: ReturnType<typeof toUiPrecisionMode>;
  moonBoundaryFlag: boolean;
  isPaid: boolean;
  isUnlocked: boolean;
  unlockTier: UnlockTier | null;
  forecastSubscriptionActive: boolean;
  refreshCount: number;
  paymentMode: PaymentMode;
  unlockSource: UnlockSource | null;
  unlockedAt: string | null;
  entryHook: EntryHook | null;
  utmSource: string | null;
  accuracyFeedback: HardResetFeedback | null;
  loveAccuracyFeedback: LoveAccuracyFeedback | null;
  confirmedFlashpointIds: string[];
  savedAlternativeLanes: string[];
  hook_proof_json: HookProofPayload;
  full_blueprint_json: FullBlueprintPayload | null;
  input: OnboardingInput;
  createdAt: string;
}

export function assertDbError(error: { code?: string; message?: string } | null) {
  if (!error) return;
  if (
    error.code === "42P01" ||
    error.code === "PGRST205" ||
    error.code === "42703" ||
    error.code === "PGRST204" ||
    error.message?.includes("does not exist")
  ) {
    const detail = error.message ? ` (${error.message})` : "";
    throw new BlueprintServiceError(
      `Supabase schema out of date. Please run supabase/migrations/001–010 (including 010_personal_nature_and_voice.sql) in your Supabase SQL Editor.${detail}`,
      500
    );
  }
  throw new BlueprintServiceError(
    error.message || "Supabase database error.",
    500
  );
}

export type SupabaseAdminLike = Pick<SupabaseClient, "from">;

export async function findNatalChart(
  chartIdOrToken: string,
  admin: SupabaseAdminLike = getSupabaseAdminClient()
): Promise<NatalChartDbRow | null> {
  const column = UUID_REGEX.test(chartIdOrToken) ? "id" : "session_token";
  const { data, error } = await admin
    .from("natal_charts")
    .select("*")
    .eq(column, chartIdOrToken)
    .maybeSingle<NatalChartDbRow>();

  if (error) assertDbError(error);
  return data ?? null;
}

export function assertOwnership(
  chart: NatalChartDbRow,
  userId?: string | null,
  sessionToken?: string | null,
  userEmail?: string | null
): void {
  const matchesUser = Boolean(userId && chart.user_id && chart.user_id === userId);
  const matchesToken = Boolean(
    sessionToken && chart.session_token === sessionToken
  );
  const matchesEmail = Boolean(
    userEmail &&
      chart.email &&
      normalizeEmail(userEmail) === normalizeEmail(chart.email)
  );

  if (matchesUser || matchesToken || matchesEmail) {
    return;
  }

  throw new BlueprintServiceError(
    "Unauthorized access to this Blueprint session.",
    403
  );
}

function buildInputSummary(
  chart: NatalChartDbRow,
  profile: {
    firstName: string;
    relationshipStatus: RelationshipStatus;
    careerMode: CareerMode;
    careerField: string;
  }
): OnboardingInput {
  return {
    email: chart.email ?? "",
    firstName: profile.firstName,
    birthDate: chart.dob,
    birthCity: chart.birth_city,
    birthLat: chart.lat,
    birthLon: chart.lon,
    birthTz: chart.tz,
    precisionMode: toUiPrecisionMode(chart.precision_mode),
    birthTime: chart.tob,
    birthWindow: chart.birth_window,
    relationshipStatus: profile.relationshipStatus,
    careerMode: profile.careerMode,
    careerField: profile.careerField,
  };
}

function formatSanitizedResponse(params: {
  bp: BlueprintDbRow;
  chart: NatalChartDbRow;
  input: OnboardingInput;
  cached: boolean;
  llmCallsMade: number;
}): BlueprintApiResponse {
  const { bp, chart, input, cached, llmCallsMade } = params;
  const isUnlocked = Boolean(bp.is_paid) || isDevUnlockPreviewEnabled();
  const forecastSubscriptionActive =
    Boolean(bp.forecast_subscription_active) ||
    (isUnlocked && isForecastTier(bp.unlock_tier));

  return {
    blueprintId: bp.id,
    chartId: chart.id,
    sessionId: chart.session_token,
    sessionToken: chart.session_token,
    cached,
    llmCallsMade,
    modelVersion: bp.model_version,
    contextHash: bp.context_hash ?? null,
    precisionMode: toUiPrecisionMode(chart.precision_mode),
    moonBoundaryFlag: chart.moon_boundary_flag,
    isPaid: Boolean(bp.is_paid),
    isUnlocked,
    unlockTier: bp.unlock_tier,
    forecastSubscriptionActive,
    refreshCount: Number(bp.refresh_count ?? 0),
    paymentMode: getPaymentMode(),
    unlockSource: bp.unlock_source ?? null,
    unlockedAt: bp.unlocked_at ?? null,
    entryHook: bp.entry_hook ?? null,
    utmSource: bp.utm_source ?? null,
    accuracyFeedback: bp.accuracy_feedback,
    loveAccuracyFeedback: bp.love_accuracy_feedback ?? null,
    confirmedFlashpointIds: Array.isArray(bp.confirmed_flashpoint_ids)
      ? bp.confirmed_flashpoint_ids
      : [],
    savedAlternativeLanes: Array.isArray(bp.saved_alternative_lanes)
      ? bp.saved_alternative_lanes
      : [],
    hook_proof_json: bp.hook_proof_json,
    // CRITICAL SERVER-SIDE REDACTION RULE:
    full_blueprint_json: isUnlocked ? bp.full_blueprint_json : null,
    input,
    createdAt: bp.created_at,
  };
}

export async function resolveProfileContext(
  chart: NatalChartDbRow,
  override?: Partial<{
    firstName: string;
    relationshipStatus: RelationshipStatus;
    careerMode: CareerMode;
    careerField: string;
  }>,
  admin: SupabaseAdminLike = getSupabaseAdminClient()
): Promise<{
  firstName: string;
  relationshipStatus: RelationshipStatus;
  careerMode: CareerMode;
  careerField: string;
}> {
  let profileRow: ProfileDbRow | null = null;
  if (chart.user_id) {
    const { data, error } = await admin
      .from("profiles")
      .select(
        "user_id, email, first_name, relationship_status, career_mode, career_field"
      )
      .eq("user_id", chart.user_id)
      .maybeSingle<ProfileDbRow>();
    if (!error && data) {
      profileRow = data;
    }
  }

  return {
    firstName:
      override?.firstName?.trim() ||
      chart.first_name?.trim() ||
      profileRow?.first_name?.trim() ||
      "Friend",
    relationshipStatus:
      override?.relationshipStatus ||
      chart.relationship_status ||
      profileRow?.relationship_status ||
      "single",
    careerMode:
      override?.careerMode ||
      chart.career_mode ||
      profileRow?.career_mode ||
      "employed",
    careerField:
      override?.careerField !== undefined
        ? override.careerField
        : chart.career_field ?? profileRow?.career_field ?? "",
  };
}

export async function synthesizeAndPersistBlueprint(params: {
  chartId: string;
  sessionToken?: string | null;
  email?: string | null;
  userId?: string | null;
  userEmail?: string | null;
  entryHook?: EntryHook | string | null;
  utmSource?: string | null;
  intent?: string | null;
  allowOwnedRefresh?: boolean;
  profileOverride?: Partial<{
    firstName: string;
    relationshipStatus: RelationshipStatus;
    careerMode: CareerMode;
    careerField: string;
  }>;
  llmProvider?: LlmProvider;
  admin?: SupabaseAdminLike;
}): Promise<BlueprintApiResponse> {
  const admin = params.admin ?? getSupabaseAdminClient();
  let chart = await findNatalChart(params.chartId, admin);

  const requestedEmail = normalizeOptionalEmail(params.email);

  if (!chart && requestedEmail) {
    const { data: emailChart, error: emailChartErr } = await admin
      .from("natal_charts")
      .select("*")
      .eq("email", requestedEmail)
      .maybeSingle<NatalChartDbRow>();
    if (emailChartErr) assertDbError(emailChartErr);
    chart = emailChart ?? null;
  }

  if (!chart) {
    throw new BlueprintServiceError("Natal chart not found.", 404);
  }

  const effectiveEmail = requestedEmail ?? normalizeOptionalEmail(chart.email);

  const { data: existingBp, error: existingErr } = await admin
    .from("blueprints")
    .select("*")
    .eq("chart_id", chart.id)
    .maybeSingle<BlueprintDbRow>();

  if (existingErr) assertDbError(existingErr);

  const isVerifiedPaidRefresh = Boolean(
    params.intent === "birth_time_upgrade" &&
      params.sessionToken &&
      params.sessionToken === chart.session_token &&
      (existingBp?.unlock_source === "beta_free" ||
        existingBp?.unlock_source === "beta_code" ||
        existingBp?.unlock_source === "stripe")
  );

  // Paid Account Privacy Guardrail: never overwrite or leak paid blueprint to unauthenticated callers
  if (
    existingBp?.is_paid === true &&
    !params.allowOwnedRefresh &&
    !isVerifiedPaidRefresh &&
    !isAuthorizedForExistingRecord({
      chartUserId: chart.user_id,
      blueprintUserId: existingBp.user_id,
      recordEmail: effectiveEmail ?? existingBp.email ?? chart.email,
      authUserId: params.userId,
      authUserEmail: params.userEmail,
    })
  ) {
    throw new ExistingPaidAccountError();
  }

  if (!existingBp && effectiveEmail) {
    const { data: paidByEmail, error: paidEmailErr } = await admin
      .from("blueprints")
      .select("id, user_id, email, is_paid")
      .eq("email", effectiveEmail)
      .eq("is_paid", true)
      .maybeSingle<Pick<BlueprintDbRow, "id" | "user_id" | "email" | "is_paid">>();
    if (paidEmailErr) assertDbError(paidEmailErr);
    if (
      paidByEmail &&
      !isAuthorizedForExistingRecord({
        chartUserId: chart.user_id,
        blueprintUserId: paidByEmail.user_id,
        recordEmail: effectiveEmail,
        authUserId: params.userId,
        authUserEmail: params.userEmail,
      })
    ) {
      throw new ExistingPaidAccountError();
    }
  }

  assertOwnership(chart, params.userId, params.sessionToken, params.userEmail);

  // Enforce PRD free birth-time refresh cap (max 2 refreshes per Blueprint)
  if (
    params.intent === "birth_time_upgrade" &&
    existingBp &&
    Number(existingBp.refresh_count ?? 0) >= MAX_FREE_BIRTH_TIME_REFRESHES
  ) {
    throw new BlueprintServiceError(
      `You have already used your ${MAX_FREE_BIRTH_TIME_REFRESHES} free exact birth-time refreshes for this Blueprint.`,
      429
    );
  }

  const profile = await resolveProfileContext(chart, params.profileOverride, admin);
  const newContextHash = computeContextHash(profile);
  const inputSummary = buildInputSummary(
    { ...chart, email: effectiveEmail ?? chart.email },
    profile
  );

  // 1. Case A — Full Cache Hit: synthesized blueprint exists AND context_hash matches!
  //    Return it immediately with 0 Gemini API calls.
  if (
    existingBp &&
    existingBp.model_version &&
    existingBp.context_hash === newContextHash
  ) {
    return formatSanitizedResponse({
      bp: existingBp,
      chart,
      input: inputSummary,
      cached: true,
      llmCallsMade: 0,
    });
  }

  // Keep chart context fields synced if caller supplied overrides or email
  const chartContextPatch: Record<string, unknown> = {};
  if (params.profileOverride?.firstName) {
    chartContextPatch.first_name = profile.firstName;
  }
  if (params.profileOverride?.relationshipStatus) {
    chartContextPatch.relationship_status = profile.relationshipStatus;
  }
  if (params.profileOverride?.careerMode) {
    chartContextPatch.career_mode = profile.careerMode;
  }
  if (params.profileOverride?.careerField !== undefined) {
    chartContextPatch.career_field = profile.careerField;
  }
  if (effectiveEmail && !chart.email) {
    chartContextPatch.email = effectiveEmail;
  }
  if (Object.keys(chartContextPatch).length > 0) {
    const { error: chartPatchErr } = await admin
      .from("natal_charts")
      .update(chartContextPatch)
      .eq("id", chart.id);
    if (chartPatchErr) assertDbError(chartPatchErr);
  }

  // 2. Run Gemini AI Synthesis + Guardrail Audit (+1 auto-repair retry if needed)
  let synthesized;
  try {
    synthesized = await synthesizeBlueprint(
      {
        normalizedChart: chart.normalized_chart_json,
        profile: {
          ...profile,
          dobIso: chart.dob,
        },
        admin,
      },
      params.llmProvider
    );
  } catch (err) {
    if (err instanceof BlueprintGuardrailError) {
      throw new BlueprintServiceError(
        "Blueprint synthesis did not pass quality guardrails. Please try again.",
        422,
        { flaggedTerms: err.flaggedTerms }
      );
    }
    throw err;
  }

  // 3. Persist both hook_proof_json and full_blueprint_json to Supabase.
  //    If existingBp already exists (Case B context change or Case C birth time update),
  //    UPDATE in place preserving id, user_id, session_token, is_paid, unlock_source, and unlocked_at!
  const resolvedEntryHook = params.entryHook
    ? normalizeEntryHook(params.entryHook)
    : existingBp?.entry_hook ?? null;
  const resolvedUtmSource =
    params.utmSource?.trim() || existingBp?.utm_source || null;

  let savedBp: BlueprintDbRow | null = null;

  if (existingBp) {
    const nextRefreshCount =
      params.intent === "birth_time_upgrade"
        ? Number(existingBp.refresh_count ?? 0) + 1
        : Number(existingBp.refresh_count ?? 0);

    const { data: updatedBp, error: updateErr } = await admin
      .from("blueprints")
      .update({
        user_id: existingBp.user_id ?? chart.user_id ?? params.userId ?? null,
        email: effectiveEmail ?? existingBp.email ?? null,
        context_hash: newContextHash,
        hook_proof_json: synthesized.payload.hook_proof_json,
        full_blueprint_json: synthesized.payload.full_blueprint_json,
        model_version: synthesized.modelVersion,
        hard_reset_engine_version: "v2_tiered_yearly_to_monthly",
        career_hook_engine_version: "v2_friendly_mentor_tiered",
        relationship_hook_engine_version: "v2_lovable_single_branch",
        refresh_count: nextRefreshCount,
        entry_hook: existingBp.entry_hook ?? resolvedEntryHook,
        utm_source: existingBp.utm_source ?? resolvedUtmSource,
      })
      .eq("id", existingBp.id)
      .select("*")
      .single<BlueprintDbRow>();

    if (updateErr) assertDbError(updateErr);
    savedBp = updatedBp;
  } else {
    const { data: insertedBp, error: upsertErr } = await admin
      .from("blueprints")
      .upsert(
        {
          chart_id: chart.id,
          user_id: chart.user_id ?? params.userId ?? null,
          session_token: chart.session_token,
          email: effectiveEmail,
          context_hash: newContextHash,
          hook_proof_json: synthesized.payload.hook_proof_json,
          full_blueprint_json: synthesized.payload.full_blueprint_json,
          model_version: synthesized.modelVersion,
          hard_reset_engine_version: "v2_tiered_yearly_to_monthly",
          career_hook_engine_version: "v2_friendly_mentor_tiered",
          relationship_hook_engine_version: "v2_lovable_single_branch",
          entry_hook: resolvedEntryHook ?? "direct",
          utm_source: resolvedUtmSource,
        },
        { onConflict: "chart_id" }
      )
      .select("*")
      .single<BlueprintDbRow>();

    if (upsertErr) assertDbError(upsertErr);
    savedBp = insertedBp;
  }

  return formatSanitizedResponse({
    bp: savedBp!,
    chart,
    input: inputSummary,
    cached: false,
    llmCallsMade: synthesized.llmCallsMade,
  });
}

export async function getBlueprintById(params: {
  chartIdOrToken: string;
  userId?: string | null;
  userEmail?: string | null;
  sessionToken?: string | null;
  llmProvider?: LlmProvider;
  admin?: SupabaseAdminLike;
  /**
   * Optional background scheduler (e.g. Next.js `after()`) so GET requests return
   * an existing cached blueprint immediately (< 300ms) while upgrading stale engine
   * versions asynchronously instead of blocking dashboard load on an LLM call.
   */
  deferStaleRefresh?: (task: () => Promise<void>) => void;
}): Promise<BlueprintApiResponse> {
  const admin = params.admin ?? getSupabaseAdminClient();
  const chart = await findNatalChart(params.chartIdOrToken, admin);
  if (!chart) {
    throw new BlueprintServiceError("Blueprint chart not found.", 404);
  }

  assertOwnership(chart, params.userId, params.sessionToken, params.userEmail);

  const { data: bp, error: bpErr } = await admin
    .from("blueprints")
    .select("*")
    .eq("chart_id", chart.id)
    .not("model_version", "is", null)
    .maybeSingle<BlueprintDbRow>();

  if (bpErr) assertDbError(bpErr);

  if (!bp) {
    throw new BlueprintServiceError(
      "Blueprint has not been synthesized yet.",
      404
    );
  }

  const profile = await resolveProfileContext(chart, undefined, admin);
  const expectedContextHash = computeContextHash(profile);
  const hasLlmConfigured = Boolean(
    params.llmProvider ||
      readCleanEnv("GEMINI_API_KEY") ||
      readCleanEnv("OPENAI_API_KEY")
  );

  // If this cached blueprint was synthesized under an older prompt/rulebook version,
  // transparently upgrade it in place (0 Astro API calls) while preserving payment/feedback state.
  if (bp.context_hash !== expectedContextHash && hasLlmConfigured) {
    const runUpgrade = async () => {
      try {
        await synthesizeAndPersistBlueprint({
          chartId: chart.id,
          sessionToken: chart.session_token,
          email: chart.email ?? bp.email ?? null,
          userId: params.userId,
          userEmail: params.userEmail,
          allowOwnedRefresh: true,
          llmProvider: params.llmProvider,
          admin,
        });
      } catch (err) {
        console.warn(
          "[getBlueprintById] Stale blueprint refresh failed; serving cached version:",
          err instanceof Error ? err.message : err
        );
      }
    };

    if (params.deferStaleRefresh) {
      params.deferStaleRefresh(runUpgrade);
    } else {
      try {
        return await synthesizeAndPersistBlueprint({
          chartId: chart.id,
          sessionToken: chart.session_token,
          email: chart.email ?? bp.email ?? null,
          userId: params.userId,
          userEmail: params.userEmail,
          allowOwnedRefresh: true,
          llmProvider: params.llmProvider,
          admin,
        });
      } catch (err) {
        console.warn(
          "[getBlueprintById] Stale blueprint refresh failed; serving cached version:",
          err instanceof Error ? err.message : err
        );
      }
    }
  }

  const inputSummary = buildInputSummary(chart, profile);

  return formatSanitizedResponse({
    bp,
    chart,
    input: inputSummary,
    cached: true,
    llmCallsMade: 0,
  });
}

export async function saveBlueprintFeedback(params: {
  chartIdOrToken: string;
  feedback?: HardResetFeedback;
  loveFeedback?: LoveAccuracyFeedback;
  confirmedFlashpointIds?: string[];
  savedAlternativeLanes?: string[];
  userId?: string | null;
  userEmail?: string | null;
  sessionToken?: string | null;
  admin?: SupabaseAdminLike;
}): Promise<{
  ok: true;
  accuracyFeedback: HardResetFeedback | null;
  loveAccuracyFeedback: LoveAccuracyFeedback | null;
  confirmedFlashpointIds: string[];
  savedAlternativeLanes: string[];
  chartId: string;
  email: string | null;
  entryHook: EntryHook | null;
}> {
  const admin = params.admin ?? getSupabaseAdminClient();
  const chart = await findNatalChart(params.chartIdOrToken, admin);
  if (!chart) {
    throw new BlueprintServiceError("Blueprint chart not found.", 404);
  }

  assertOwnership(chart, params.userId, params.sessionToken, params.userEmail);

  const patch: Record<string, unknown> = {};
  if (params.feedback !== undefined) {
    patch.accuracy_feedback = params.feedback;
  }
  if (params.loveFeedback !== undefined) {
    patch.love_accuracy_feedback = params.loveFeedback;
  }
  if (params.confirmedFlashpointIds !== undefined) {
    patch.confirmed_flashpoint_ids = params.confirmedFlashpointIds;
  }
  if (params.savedAlternativeLanes !== undefined) {
    patch.saved_alternative_lanes = params.savedAlternativeLanes;
  }

  const { data: updated, error } = await admin
    .from("blueprints")
    .update(patch)
    .eq("chart_id", chart.id)
    .select(
      "chart_id, accuracy_feedback, love_accuracy_feedback, confirmed_flashpoint_ids, saved_alternative_lanes, email, entry_hook"
    )
    .maybeSingle<{
      chart_id: string;
      accuracy_feedback: HardResetFeedback | null;
      love_accuracy_feedback?: LoveAccuracyFeedback | null;
      confirmed_flashpoint_ids?: string[] | null;
      saved_alternative_lanes?: string[] | null;
      email: string | null;
      entry_hook: EntryHook | null;
    }>();

  if (error) assertDbError(error);
  if (!updated) {
    throw new BlueprintServiceError("Blueprint not found for this chart.", 404);
  }

  return {
    ok: true,
    chartId: updated.chart_id,
    accuracyFeedback: updated.accuracy_feedback ?? null,
    loveAccuracyFeedback: updated.love_accuracy_feedback ?? null,
    confirmedFlashpointIds: Array.isArray(updated.confirmed_flashpoint_ids)
      ? updated.confirmed_flashpoint_ids
      : [],
    savedAlternativeLanes: Array.isArray(updated.saved_alternative_lanes)
      ? updated.saved_alternative_lanes
      : [],
    email: updated.email ?? chart.email ?? null,
    entryHook: updated.entry_hook ?? null,
  };
}

function isV2RelationshipStored(bp: BlueprintDbRow): boolean {
  const freeRel = bp.hook_proof_json?.relationship as unknown as
    | Record<string, unknown>
    | undefined;
  const paidRel = bp.full_blueprint_json?.relationship as unknown as
    | Record<string, unknown>
    | undefined;
  return Boolean(
    freeRel &&
      typeof freeRel.lovableContradictionHeadline === "string" &&
      paidRel &&
      typeof paidRel.relationshipStatus === "string" &&
      "next12Months" in paidRel
  );
}

/**
 * Updates relationship_status on natal_charts (+ profiles if signed in) and re-synthesizes
 * ONLY Hook #2 (`relationship`), preserving Hard Reset, Career, Eras, Self-Sabotage, and payment state.
 */
export async function updateRelationshipStatusAndResynthesize(params: {
  chartIdOrToken: string;
  relationshipStatus: RelationshipStatus;
  userId?: string | null;
  userEmail?: string | null;
  sessionToken?: string | null;
  llmProvider?: LlmProvider;
  admin?: SupabaseAdminLike;
}): Promise<BlueprintApiResponse> {
  const admin = params.admin ?? getSupabaseAdminClient();
  const chart = await findNatalChart(params.chartIdOrToken, admin);
  if (!chart) {
    throw new BlueprintServiceError("Blueprint chart not found.", 404);
  }

  assertOwnership(chart, params.userId, params.sessionToken, params.userEmail);

  const { data: existingBp, error: bpErr } = await admin
    .from("blueprints")
    .select("*")
    .eq("chart_id", chart.id)
    .not("model_version", "is", null)
    .maybeSingle<BlueprintDbRow>();

  if (bpErr) assertDbError(bpErr);
  if (!existingBp) {
    throw new BlueprintServiceError(
      "Blueprint has not been synthesized yet.",
      404
    );
  }

  const canonicalStatus = normalizeRelationshipStatus(params.relationshipStatus);
  const existingProfile = await resolveProfileContext(chart, undefined, admin);
  const previousCanonical = normalizeRelationshipStatus(
    existingProfile.relationshipStatus
  );

  const updatedProfile = {
    ...existingProfile,
    relationshipStatus: canonicalStatus,
  };
  const updatedContextHash = computeContextHash(updatedProfile);
  const inputSummary = buildInputSummary(
    { ...chart, relationship_status: canonicalStatus },
    updatedProfile
  );

  const storedStatus = (
    existingBp.hook_proof_json?.relationship as unknown as
      | { relationshipStatus?: string }
      | undefined
  )?.relationshipStatus;

  if (
    storedStatus === canonicalStatus &&
    isV2RelationshipStored(existingBp) &&
    existingBp.relationship_hook_engine_version === "v2_lovable_single_branch"
  ) {
    return formatSanitizedResponse({
      bp: existingBp,
      chart: { ...chart, relationship_status: canonicalStatus },
      input: inputSummary,
      cached: true,
      llmCallsMade: 0,
    });
  }

  let relResult;
  try {
    relResult = await synthesizeRelationshipOnly(
      {
        normalizedChart: chart.normalized_chart_json,
        firstName: existingProfile.firstName,
        relationshipStatus: canonicalStatus,
        admin,
      },
      params.llmProvider
    );
  } catch (err) {
    if (err instanceof BlueprintGuardrailError) {
      throw new BlueprintServiceError(
        "Relationship Mirror synthesis did not pass quality guardrails. Please try again.",
        422,
        { flaggedTerms: err.flaggedTerms }
      );
    }
    throw err;
  }

  const { error: chartPatchErr } = await admin
    .from("natal_charts")
    .update({ relationship_status: canonicalStatus })
    .eq("id", chart.id);
  if (chartPatchErr) assertDbError(chartPatchErr);

  if (chart.user_id) {
    await admin
      .from("profiles")
      .update({ relationship_status: canonicalStatus })
      .eq("user_id", chart.user_id);
  }

  const nextFreePayload: HookProofPayload = {
    ...existingBp.hook_proof_json,
    relationship: relResult.hookProofRelationship,
  };
  const nextPaidPayload: FullBlueprintPayload = {
    ...existingBp.full_blueprint_json,
    relationship: relResult.fullBlueprintRelationship,
  };

  const { data: updatedBp, error: updateBpErr } = await admin
    .from("blueprints")
    .update({
      context_hash: updatedContextHash,
      hook_proof_json: nextFreePayload,
      full_blueprint_json: nextPaidPayload,
      relationship_hook_engine_version: "v2_lovable_single_branch",
      love_accuracy_feedback:
        previousCanonical !== canonicalStatus
          ? null
          : existingBp.love_accuracy_feedback ?? null,
    })
    .eq("id", existingBp.id)
    .select("*")
    .single<BlueprintDbRow>();

  if (updateBpErr) assertDbError(updateBpErr);

  return formatSanitizedResponse({
    bp: updatedBp!,
    chart: { ...chart, relationship_status: canonicalStatus },
    input: inputSummary,
    cached: false,
    llmCallsMade: relResult.llmCallsMade,
  });
}

interface ReflectionDbRow {
  id: string;
  chart_id: string;
  user_id: string | null;
  hook_key: HookKey;
  note_text: string;
  created_at: string;
}

export async function listBlueprintReflections(params: {
  chartIdOrToken: string;
  userId?: string | null;
  userEmail?: string | null;
  sessionToken?: string | null;
  admin?: SupabaseAdminLike;
}): Promise<ReflectionNote[]> {
  const admin = params.admin ?? getSupabaseAdminClient();
  const chart = await findNatalChart(params.chartIdOrToken, admin);
  if (!chart) {
    throw new BlueprintServiceError("Blueprint chart not found.", 404);
  }

  assertOwnership(chart, params.userId, params.sessionToken, params.userEmail);

  const { data, error } = await admin
    .from("blueprint_reflections")
    .select("id, chart_id, user_id, hook_key, note_text, created_at")
    .eq("chart_id", chart.id)
    .limit(100);

  if (error) assertDbError(error);

  const rows = ((data as ReflectionDbRow[] | null) ?? []).sort((a, b) =>
    String(b.created_at ?? "").localeCompare(String(a.created_at ?? ""))
  );

  return rows.map((row) => ({
    id: row.id,
    hookKey: row.hook_key,
    noteText: row.note_text,
    createdAt: row.created_at,
  }));
}

export async function createBlueprintReflection(params: {
  chartIdOrToken: string;
  hookKey: HookKey;
  noteText: string;
  userId?: string | null;
  userEmail?: string | null;
  sessionToken?: string | null;
  admin?: SupabaseAdminLike;
}): Promise<ReflectionNote> {
  const admin = params.admin ?? getSupabaseAdminClient();
  const chart = await findNatalChart(params.chartIdOrToken, admin);
  if (!chart) {
    throw new BlueprintServiceError("Blueprint chart not found.", 404);
  }

  assertOwnership(chart, params.userId, params.sessionToken, params.userEmail);

  const trimmed = params.noteText.trim();
  if (!trimmed) {
    throw new BlueprintServiceError("Reflection note cannot be empty.", 400);
  }

  const { data, error } = await admin
    .from("blueprint_reflections")
    .insert({
      chart_id: chart.id,
      user_id: params.userId ?? chart.user_id ?? null,
      hook_key: params.hookKey,
      note_text: trimmed,
    })
    .select("id, chart_id, user_id, hook_key, note_text, created_at")
    .single<ReflectionDbRow>();

  if (error) assertDbError(error);

  await logFunnelEvent({
    chartId: chart.id,
    email: chart.email ?? params.userEmail ?? null,
    eventName: "reflection_saved",
    metadata: { hook_key: params.hookKey },
    admin,
  });

  return {
    id: data!.id,
    hookKey: data!.hook_key,
    noteText: data!.note_text,
    createdAt: data!.created_at,
  };
}

export async function updateForecastSubscriptionBeta(params: {
  chartIdOrToken: string;
  active: boolean;
  userId?: string | null;
  userEmail?: string | null;
  sessionToken?: string | null;
  admin?: SupabaseAdminLike;
}): Promise<{ forecastSubscriptionActive: boolean; chartId: string }> {
  const admin = params.admin ?? getSupabaseAdminClient();
  const chart = await findNatalChart(params.chartIdOrToken, admin);
  if (!chart) {
    throw new BlueprintServiceError("Blueprint chart not found.", 404);
  }

  assertOwnership(chart, params.userId, params.sessionToken, params.userEmail);

  if (getPaymentMode() === "stripe" && params.active) {
    throw new BlueprintServiceError(
      "Direct forecast activation is disabled in Stripe billing mode. Please complete Stripe Checkout.",
      403
    );
  }

  const { data: bp, error: bpErr } = await admin
    .from("blueprints")
    .select("id, is_paid, entry_hook, email")
    .eq("chart_id", chart.id)
    .maybeSingle<{
      id: string;
      is_paid: boolean;
      entry_hook: EntryHook | null;
      email: string | null;
    }>();

  if (bpErr) assertDbError(bpErr);
  if (!bp) {
    throw new BlueprintServiceError("Blueprint not found for this chart.", 404);
  }
  if (!bp.is_paid && !isDevUnlockPreviewEnabled()) {
    throw new BlueprintServiceError(
      "Unlock your full Blueprint before activating the 12-Month Forecast.",
      403
    );
  }

  const { error: updateErr } = await admin
    .from("blueprints")
    .update({
      forecast_subscription_active: params.active,
      ...(params.active ? { unlock_tier: "forecast_monthly_599" } : {}),
    })
    .eq("id", bp.id);

  if (updateErr) assertDbError(updateErr);

  if (params.active) {
    await logFunnelEvent({
      chartId: chart.id,
      email: chart.email ?? bp.email ?? params.userEmail ?? null,
      eventName: "forecast_subscription_activated",
      entryHook: bp.entry_hook,
      metadata: { mode: "beta" },
      admin,
    });
  }

  return {
    forecastSubscriptionActive: params.active,
    chartId: chart.id,
  };
}
