import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import {
  buildDailyCommandCenterData,
  selectDailyDirective,
} from "@/lib/astro/dailyTransitEngine";
import {
  getJupiterSignAt,
  getMarsSignAt,
  getRahuSignAt,
  getSaturnSignAt,
} from "@/lib/astro/ephemeris/historicalTransits";
import {
  computeSynergyComparison,
  SYNERGY_ENGINE_VERSION,
} from "@/lib/astro/synergyEngine";
import { auditBlueprintOutput } from "@/lib/llm/guardrails";
import { LlmProvider, LlmProviderError } from "@/lib/llm/provider";
import { ResilientLlmProvider } from "@/lib/llm/resilientProvider";
import { checkRateLimitAsync, resetRateLimiter } from "@/lib/rateLimit";
import { getBlueprintById } from "@/lib/supabase/blueprintSession";
import {
  claimSynergyPartnerAccount,
  createSynergyInviteLink,
} from "@/lib/supabase/synergySession";
import {
  makeChandanExactChart,
  makeChartBundleResult,
  makeCleanBlueprintPayload,
} from "./helpers/fixtures";
import { InMemorySupabaseAdmin } from "./helpers/mockSupabase";

test("ResilientLlmProvider uses primary when healthy and fails over to OpenAI on 503/429/timeout", async () => {
  const schema = z.object({ ok: z.boolean(), source: z.string() });

  let geminiCalls = 0;
  let openaiCalls = 0;

  const healthyGemini: LlmProvider = {
    providerName: "gemini",
    modelName: "gemini-3.8-flash",
    async generateStructuredJson(_s, _u, sc) {
      geminiCalls += 1;
      return sc.parse({ ok: true, source: "gemini" });
    },
  };
  const fallbackOpenAi: LlmProvider = {
    providerName: "openai",
    modelName: "gpt-4.1-mini",
    async generateStructuredJson(_s, _u, sc) {
      openaiCalls += 1;
      return sc.parse({ ok: true, source: "openai" });
    },
  };

  // 1. Healthy primary -> never calls fallback
  const p1 = new ResilientLlmProvider([healthyGemini, fallbackOpenAi]);
  const r1 = await p1.generateStructuredJson("sys", {}, schema);
  assert.equal(r1.source, "gemini");
  assert.equal(p1.modelName, "gemini-3.8-flash");
  assert.equal(geminiCalls, 1);
  assert.equal(openaiCalls, 0);

  // 2. 503 on Gemini -> seamlessly fails over to OpenAI and updates modelName
  const failingGemini: LlmProvider = {
    providerName: "gemini",
    modelName: "gemini-3.8-flash",
    async generateStructuredJson() {
      throw new LlmProviderError("503 high demand", 503, false);
    },
  };
  const p2 = new ResilientLlmProvider([failingGemini, fallbackOpenAi]);
  const r2 = await p2.generateStructuredJson("sys", {}, schema);
  assert.equal(r2.source, "openai");
  assert.equal(p2.modelName, "openai:gpt-4.1-mini");
  assert.equal(openaiCalls, 1);

  // 3. Deterministic 400 error does NOT silently fail over
  const badRequestGemini: LlmProvider = {
    providerName: "gemini",
    modelName: "gemini-3.8-flash",
    async generateStructuredJson() {
      throw new LlmProviderError("Bad request", 400, false);
    },
  };
  const p3 = new ResilientLlmProvider([badRequestGemini, fallbackOpenAi]);
  await assert.rejects(
    () => p3.generateStructuredJson("sys", {}, schema),
    (err: unknown) => err instanceof LlmProviderError && err.statusCode === 400
  );
  assert.equal(openaiCalls, 1);
});

test("auditBlueprintOutput flags meta-system phrasing (supplied fit score / recorded dates)", () => {
  const payload = makeCleanBlueprintPayload("married");
  payload.full_blueprint_json.career.next12Months.bigPictureSummary =
    "Based on this supplied fit score and recorded dates, pace your outreach steadily.";

  const audit = auditBlueprintOutput(payload);
  assert.equal(audit.passed, false);
  assert.ok(
    audit.violations.some((v) => v.category === "meta_system_leak"),
    `Expected meta_system_leak violation, got: ${JSON.stringify(audit.violations)}`
  );
});

test("synergyEngine symmetric default mode guarantees A×B === B×A across all 8 dimensions", () => {
  const chandan = makeChandanExactChart().normalizedChartJson;
  const partner = makeChartBundleResult("exact").normalizedChartJson;
  partner.corePlacements.moon!.zodiac = "Libra";
  partner.corePlacements.moon!.rasiNo = 7;
  partner.corePlacements.moon!.nakshatra = "Vishakha";
  partner.corePlacements.moon!.localDegree = 27.6;

  const ab = computeSynergyComparison({
    ownerFirstName: "Chandan",
    ownerDob: "1989-09-17",
    ownerChart: chandan,
    partnerFirstName: "Michelle",
    partnerDob: "1992-06-12",
    partnerChart: partner,
    relationshipContext: "romantic",
  });

  const ba = computeSynergyComparison({
    ownerFirstName: "Michelle",
    ownerDob: "1992-06-12",
    ownerChart: partner,
    partnerFirstName: "Chandan",
    partnerDob: "1989-09-17",
    partnerChart: chandan,
    relationshipContext: "romantic",
  });

  assert.equal(ab.engineVersion, SYNERGY_ENGINE_VERSION);
  assert.equal(ab.overallScore, ba.overallScore);
  assert.equal(ab.rawPoints.earned, ba.rawPoints.earned);

  const abByKey = Object.fromEntries(ab.dimensions.map((d) => [d.key, d.earned]));
  const baByKey = Object.fromEntries(ba.dimensions.map((d) => [d.key, d.earned]));
  assert.deepEqual(abByKey, baByKey);
});

test("claimSynergyPartnerAccount links an authenticated Partner B chart onto an open synergy link", async () => {
  const db = new InMemorySupabaseAdmin();
  const ownerChart = makeChandanExactChart();
  const partnerChart = makeChartBundleResult("exact");

  db.tables.natal_charts.push(
    {
      id: "11111111-1111-4111-8111-111111111111",
      user_id: "user_owner",
      session_token: "pb_owner",
      email: "owner@example.com",
      first_name: "Chandan",
      dob: "1989-09-17",
      precision_mode: "exact",
      moon_boundary_flag: false,
      normalized_chart_json: ownerChart.normalizedChartJson,
    },
    {
      id: "22222222-2222-4222-8222-222222222222",
      user_id: "user_partner",
      session_token: "pb_partner",
      email: "partner@example.com",
      first_name: "Michelle",
      dob: "1992-06-12",
      precision_mode: "exact",
      moon_boundary_flag: false,
      normalized_chart_json: partnerChart.normalizedChartJson,
    }
  );

  const link = await createSynergyInviteLink(
    {
      chartIdOrToken: "11111111-1111-4111-8111-111111111111",
      relationshipContext: "romantic",
      userId: "user_owner",
    },
    { admin: db.asAdminClient() }
  );

  const claimed = await claimSynergyPartnerAccount(
    {
      shareToken: link.shareToken,
      userId: "user_partner",
      userEmail: "partner@example.com",
    },
    { admin: db.asAdminClient() }
  );

  assert.equal(claimed.claimed, true);
  assert.equal(claimed.partnerChartId, "22222222-2222-4222-8222-222222222222");
  assert.equal(claimed.comparison.participants.partnerFirstName, "Michelle");
});

test("checkRateLimitAsync uses Upstash Redis REST pipeline when configured and enforces 429 cleanly", async () => {
  resetRateLimiter();
  let redisCount = 0;

  const mockRedisFetch = (async (_url: unknown, init?: RequestInit) => {
    const cmds = JSON.parse(String(init?.body ?? "[]")) as Array<unknown[]>;
    if (cmds[0]?.[0] === "ZREM") {
      redisCount = Math.max(0, redisCount - 1);
      return new Response(JSON.stringify([{ result: 1 }]), { status: 200 });
    }
    redisCount += 1;
    return new Response(
      JSON.stringify([
        { result: 0 },
        { result: 1 },
        { result: redisCount },
        { result: 1 },
      ]),
      { status: 200 }
    );
  }) as typeof fetch;

  const r1 = await checkRateLimitAsync("test:ip", 2, 60_000, {
    redisUrl: "https://redis.example.com",
    redisToken: "secret-token",
    fetchFn: mockRedisFetch,
  });
  const r2 = await checkRateLimitAsync("test:ip", 2, 60_000, {
    redisUrl: "https://redis.example.com",
    redisToken: "secret-token",
    fetchFn: mockRedisFetch,
  });
  const r3 = await checkRateLimitAsync("test:ip", 2, 60_000, {
    redisUrl: "https://redis.example.com",
    redisToken: "secret-token",
    fetchFn: mockRedisFetch,
  });

  assert.equal(r1.allowed, true);
  assert.equal(r1.store, "upstash_redis");
  assert.equal(r2.allowed, true);
  assert.equal(r3.allowed, false);
  assert.equal(r3.store, "upstash_redis");
});

test("Daily Command Center B1/B2/B3: Day 0 hero parity, 14-day directive variety, and post-2030 ephemeris advance", () => {
  const chart = makeChandanExactChart().normalizedChartJson;

  // B1: Today Hero and sevenDayCalendar[0] match exact timestamp even late at night
  const payload = buildDailyCommandCenterData({
    chartId: "chart_b1",
    normalizedChart: chart,
    tzOffsetHours: -6,
    careerMode: "employed_hybrid",
    relationshipStatus: "single",
    excludedDirectiveIds: [],
    memoryTags: [],
    somaticResetsCompletedToday: 0,
    referenceDate: new Date("2026-12-23T04:30:00Z"),
  });
  assert.equal(payload.toneStatus, payload.sevenDayCalendar[0].status);
  assert.equal(payload.bandwidthScore, payload.sevenDayCalendar[0].bandwidthScore);

  // B2: 14 consecutive days rotate across general + affinity directives (>= 7 distinct for GREEN)
  const seen = new Set<string>();
  const rollingExcluded: string[] = [];
  for (let day = 1; day <= 14; day++) {
    const picked = selectDailyDirective({
      chartId: "chart_b2_rotation",
      dateIso: `2026-12-${String(day).padStart(2, "0")}`,
      toneStatus: "GREEN",
      careerMode: "employed_hybrid",
      relationshipStatus: "single",
      excludedDirectiveIds: rollingExcluded.slice(-3),
    });
    assert.ok(!rollingExcluded.slice(-3).includes(picked.directiveId));
    seen.add(picked.directiveId);
    rollingExcluded.push(picked.directiveId);
  }
  assert.ok(
    seen.size >= 8,
    `Expected broad rotation across affinity + general pool, got ${seen.size} distinct directives`
  );

  // B3: Post-2030 ephemeris advances smoothly instead of clamping on 2030 signs
  const d2032 = new Date("2032-06-15T00:00:00Z");
  const d2038 = new Date("2038-06-15T00:00:00Z");
  assert.notEqual(getSaturnSignAt(d2032), getSaturnSignAt(d2038));
  assert.notEqual(getJupiterSignAt(d2032), getJupiterSignAt(d2038));
  assert.notEqual(getRahuSignAt(d2032), getRahuSignAt(d2038));
  assert.ok(getMarsSignAt(d2032) >= 1 && getMarsSignAt(d2032) <= 12);
  assert.ok(getMarsSignAt(d2038) >= 1 && getMarsSignAt(d2038) <= 12);
});

test("getBlueprintById with deferStaleRefresh returns cached blueprint immediately and runs upgrade asynchronously", async () => {
  const db = new InMemorySupabaseAdmin();
  const chart = makeChandanExactChart();
  const payload = makeCleanBlueprintPayload("married");

  db.tables.natal_charts.push({
    id: "33333333-3333-4333-8333-333333333333",
    user_id: null,
    session_token: "pb_stale_fast_1",
    email: "fast@example.com",
    dob: "1989-09-17",
    tob: "20:56",
    birth_window: null,
    precision_mode: "exact",
    birth_city: "Austin, TX",
    lat: 30.267,
    lon: -97.743,
    tz: -5,
    moon_boundary_flag: false,
    first_name: "Chandan",
    relationship_status: "married",
    career_mode: "employed_hybrid",
    career_field: "Software",
    normalized_chart_json: chart.normalizedChartJson,
    created_at: new Date().toISOString(),
  });
  db.tables.blueprints.push({
    id: "44444444-4444-4444-8444-444444444444",
    chart_id: "33333333-3333-4333-8333-333333333333",
    user_id: null,
    session_token: "pb_stale_fast_1",
    email: "fast@example.com",
    context_hash: "stale_v4_hash",
    hook_proof_json: payload.hook_proof_json,
    full_blueprint_json: payload.full_blueprint_json,
    model_version: "gemini-3.1-flash-lite",
    is_paid: true,
    unlock_tier: "one_time_999",
    unlock_source: "beta_free",
    created_at: new Date().toISOString(),
  });

  let llmCalls = 0;
  const stubLlm: LlmProvider = {
    providerName: "stub",
    modelName: "gemini-3.1-flash-lite",
    async generateStructuredJson(_s, _u, schema) {
      llmCalls += 1;
      return schema.parse(structuredClone(payload));
    },
  };

  let deferredTask: (() => Promise<void>) | null = null;
  const immediate = await getBlueprintById({
    chartIdOrToken: "pb_stale_fast_1",
    sessionToken: "pb_stale_fast_1",
    llmProvider: stubLlm,
    admin: db.asAdminClient(),
    deferStaleRefresh: (task) => {
      deferredTask = task;
    },
  });

  // Returned immediately with 0 blocking LLM calls
  assert.equal(immediate.cached, true);
  assert.equal(immediate.llmCallsMade, 0);
  assert.equal(llmCalls, 0);
  assert.ok(deferredTask, "Expected stale refresh task to be scheduled");

  // Running the deferred task upgrades context_hash in place cleanly
  await (deferredTask as () => Promise<void>)();
  assert.equal(llmCalls, 1);
  assert.notEqual(db.tables.blueprints[0].context_hash, "stale_v4_hash");
});
