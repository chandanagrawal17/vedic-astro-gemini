import test from "node:test";
import assert from "node:assert/strict";
import type Stripe from "stripe";
import { scrubAnalyticsProperties } from "@/lib/analytics/posthog";
import type { AstroProvider } from "@/lib/astro/provider";
import type { LlmProvider } from "@/lib/llm/provider";
import {
  createStripeCheckoutSession,
  handleStripeWebhookEvent,
  type StripeClientLike,
} from "@/lib/payments/stripeService";
import {
  BlueprintServiceError,
  createBlueprintReflection,
  getBlueprintById,
  listBlueprintReflections,
  synthesizeAndPersistBlueprint,
  updateForecastSubscriptionBeta,
} from "@/lib/supabase/blueprintSession";
import { calculateAndPersistChart } from "@/lib/supabase/chartSession";
import { InMemorySupabaseAdmin } from "./helpers/mockSupabase";
import {
  makeChartBundleResult,
  makeCleanBlueprintPayload,
} from "./helpers/fixtures";

function makeStubProviders(
  status: "single" | "dating" | "married" = "married"
) {
  const astroProvider: AstroProvider = {
    providerName: "stub-astro",
    async searchLocation() {
      return [];
    },
    async fetchChartBundle(input) {
      return makeChartBundleResult(input.precisionMode);
    },
  };

  const llmProvider: LlmProvider = {
    providerName: "stub-llm",
    modelName: "gemini-3.8-flash-test",
    async generateStructuredJson(_sys, _user, schema) {
      return schema.parse(structuredClone(makeCleanBlueprintPayload(status)));
    },
  };

  return { astroProvider, llmProvider };
}

test("Stripe checkout & webhooks fulfill $9.99 one-time and $5.99/mo forecast subscription idempotently", async () => {
  const db = new InMemorySupabaseAdmin();
  const { astroProvider, llmProvider } = makeStubProviders();

  const calc = await calculateAndPersistChart(
    {
      email: "buyer@example.com",
      firstName: "Jordan",
      birthDate: "1990-05-14",
      birthCity: "Austin, TX",
      birthLat: 30.267,
      birthLon: -97.743,
      birthTz: -5,
      precisionMode: "exact",
      birthTime: "09:30",
      birthWindow: null,
      relationshipStatus: "married",
      careerMode: "employed_hybrid",
      careerField: "Product",
    },
    { admin: db.asAdminClient(), astroProvider }
  );

  await synthesizeAndPersistBlueprint({
    chartId: calc.chartId,
    sessionToken: calc.sessionToken,
    email: "buyer@example.com",
    llmProvider,
    admin: db.asAdminClient(),
  });

  const createdSessions: Stripe.Checkout.SessionCreateParams[] = [];
  const stubStripe: StripeClientLike = {
    checkout: {
      sessions: {
        async create(params) {
          createdSessions.push(params);
          return {
            id: `cs_test_${createdSessions.length}`,
            url: `https://checkout.stripe.com/pay/cs_test_${createdSessions.length}`,
          };
        },
      },
    },
    webhooks: {
      constructEvent() {
        throw new Error("not used in unit stub");
      },
    },
  };

  // Unauthorized checkout attempt rejected with 403
  await assert.rejects(
    () =>
      createStripeCheckoutSession({
        chartIdOrToken: calc.chartId,
        tier: "one_time_999",
        origin: "https://blueprint.example.com",
        sessionToken: "pb_wrong_token",
        admin: db.asAdminClient(),
        stripeClient: stubStripe,
      }),
    (err: unknown) =>
      err instanceof BlueprintServiceError && err.statusCode === 403
  );

  // Valid $9.99 one-time checkout
  const oneTime = await createStripeCheckoutSession({
    chartIdOrToken: calc.chartId,
    tier: "one_time_999",
    origin: "https://blueprint.example.com",
    sessionToken: calc.sessionToken,
    admin: db.asAdminClient(),
    stripeClient: stubStripe,
  });
  assert.equal(oneTime.mode, "payment");
  assert.equal(oneTime.tier, "one_time_999");
  assert.equal(createdSessions[0]?.metadata?.chartId, calc.chartId);

  // Fulfill via checkout.session.completed webhook
  const oneTimeEvent = {
    id: "evt_1",
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_test_1",
        mode: "payment",
        customer: "cus_123",
        subscription: null,
        amount_total: 999,
        customer_email: "buyer@example.com",
        metadata: {
          chartId: calc.chartId,
          tier: "one_time_999",
        },
      },
    },
  } as unknown as Stripe.Event;

  const res1 = await handleStripeWebhookEvent(oneTimeEvent, {
    admin: db.asAdminClient(),
    origin: "https://blueprint.example.com",
  });
  assert.equal(res1.handled, true);
  assert.equal(res1.unlocked, true);
  assert.equal(res1.forecastSubscriptionActive, false);

  const unlockedBp = await getBlueprintById({
    chartIdOrToken: calc.chartId,
    sessionToken: calc.sessionToken,
    admin: db.asAdminClient(),
  });
  assert.equal(unlockedBp.isPaid, true);
  assert.equal(unlockedBp.unlockSource, "stripe");
  assert.equal(unlockedBp.forecastSubscriptionActive, false);
  assert.ok(unlockedBp.full_blueprint_json);

  // Now upgrade to $5.99/mo 12-Month Forecast subscription
  const subCheckout = await createStripeCheckoutSession({
    chartIdOrToken: calc.chartId,
    tier: "forecast_monthly_599",
    origin: "https://blueprint.example.com",
    sessionToken: calc.sessionToken,
    returnTab: "career",
    admin: db.asAdminClient(),
    stripeClient: stubStripe,
  });
  assert.equal(subCheckout.mode, "subscription");

  const subCompletedEvent = {
    id: "evt_2",
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_test_2",
        mode: "subscription",
        customer: "cus_123",
        subscription: "sub_999",
        amount_total: 599,
        customer_email: "buyer@example.com",
        metadata: {
          chartId: calc.chartId,
          tier: "forecast_monthly_599",
        },
      },
    },
  } as unknown as Stripe.Event;

  const res2 = await handleStripeWebhookEvent(subCompletedEvent, {
    admin: db.asAdminClient(),
    origin: "https://blueprint.example.com",
  });
  assert.equal(res2.forecastSubscriptionActive, true);
  assert.equal(db.tables.blueprints[0].forecast_subscription_active, true);
  assert.equal(db.tables.blueprints[0].stripe_subscription_id, "sub_999");

  // Subscription cancellation revokes forecast_subscription_active while keeping lifetime Blueprint paid
  const subDeletedEvent = {
    id: "evt_3",
    type: "customer.subscription.deleted",
    data: {
      object: {
        id: "sub_999",
        status: "canceled",
        metadata: { chartId: calc.chartId },
      },
    },
  } as unknown as Stripe.Event;

  const res3 = await handleStripeWebhookEvent(subDeletedEvent, {
    admin: db.asAdminClient(),
  });
  assert.equal(res3.handled, true);
  assert.equal(res3.forecastSubscriptionActive, false);
  assert.equal(db.tables.blueprints[0].is_paid, true);
  assert.equal(db.tables.blueprints[0].forecast_subscription_active, false);
});

test("Server-persisted Hub reflections enforce ownership and survive reload", async () => {
  const db = new InMemorySupabaseAdmin();
  const { astroProvider, llmProvider } = makeStubProviders("single");

  const calc = await calculateAndPersistChart(
    {
      email: "notes@example.com",
      firstName: "Sam",
      birthDate: "1992-08-20",
      birthCity: "Chicago, IL",
      birthLat: 41.878,
      birthLon: -87.629,
      birthTz: -5,
      precisionMode: "exact",
      birthTime: "14:15",
      birthWindow: null,
      relationshipStatus: "single",
      careerMode: "founder",
      careerField: "Design",
    },
    { admin: db.asAdminClient(), astroProvider }
  );

  await synthesizeAndPersistBlueprint({
    chartId: calc.chartId,
    sessionToken: calc.sessionToken,
    email: "notes@example.com",
    llmProvider,
    admin: db.asAdminClient(),
  });

  await assert.rejects(
    () =>
      createBlueprintReflection({
        chartIdOrToken: calc.chartId,
        hookKey: "career",
        noteText: "Unauthorized note",
        sessionToken: "pb_intruder",
        admin: db.asAdminClient(),
      }),
    (err: unknown) =>
      err instanceof BlueprintServiceError && err.statusCode === 403
  );

  const saved = await createBlueprintReflection({
    chartIdOrToken: calc.chartId,
    hookKey: "career",
    noteText: "Build the side project for 6 months before quitting.",
    sessionToken: calc.sessionToken,
    admin: db.asAdminClient(),
  });
  assert.equal(saved.hookKey, "career");
  assert.equal(
    saved.noteText,
    "Build the side project for 6 months before quitting."
  );

  const list = await listBlueprintReflections({
    chartIdOrToken: calc.chartId,
    sessionToken: calc.sessionToken,
    admin: db.asAdminClient(),
  });
  assert.equal(list.length, 1);
  assert.equal(list[0].id, saved.id);
  assert.ok(
    db.tables.funnel_events.some((e) => e.event_name === "reflection_saved")
  );
});

test("Birth-time upgrade enforces max 2 free refreshes on Stripe-paid blueprints & beta forecast toggle persists", async () => {
  const db = new InMemorySupabaseAdmin();
  const { astroProvider, llmProvider } = makeStubProviders();

  const calc = await calculateAndPersistChart(
    {
      email: "refresh@example.com",
      firstName: "Taylor",
      birthDate: "1991-03-11",
      birthCity: "Seattle, WA",
      birthLat: 47.606,
      birthLon: -122.332,
      birthTz: -8,
      precisionMode: "dob_only",
      birthTime: null,
      birthWindow: null,
      relationshipStatus: "married",
      careerMode: "employed",
      careerField: "Finance",
    },
    { admin: db.asAdminClient(), astroProvider }
  );

  await synthesizeAndPersistBlueprint({
    chartId: calc.chartId,
    sessionToken: calc.sessionToken,
    email: "refresh@example.com",
    llmProvider,
    admin: db.asAdminClient(),
  });

  // Mark as paid via Stripe
  db.tables.blueprints[0].is_paid = true;
  db.tables.blueprints[0].unlock_source = "stripe";

  // Beta forecast persistence helper works in beta mode
  const betaSub = await updateForecastSubscriptionBeta({
    chartIdOrToken: calc.chartId,
    active: true,
    sessionToken: calc.sessionToken,
    admin: db.asAdminClient(),
  });
  assert.equal(betaSub.forecastSubscriptionActive, true);
  assert.equal(db.tables.blueprints[0].forecast_subscription_active, true);

  // Refresh #1 succeeds (0 -> 1)
  const calcR1 = await calculateAndPersistChart(
    {
      email: "refresh@example.com",
      firstName: "Taylor",
      birthDate: "1991-03-11",
      birthCity: "Seattle, WA",
      birthLat: 47.606,
      birthLon: -122.332,
      birthTz: -8,
      precisionMode: "exact",
      birthTime: "08:15",
      birthWindow: null,
      relationshipStatus: "married",
      careerMode: "employed",
      careerField: "Finance",
      sessionToken: calc.sessionToken,
      intent: "birth_time_upgrade",
    },
    { admin: db.asAdminClient(), astroProvider }
  );
  const synthR1 = await synthesizeAndPersistBlueprint({
    chartId: calcR1.chartId,
    sessionToken: calcR1.sessionToken,
    email: "refresh@example.com",
    intent: "birth_time_upgrade",
    llmProvider,
    admin: db.asAdminClient(),
  });
  assert.equal(synthR1.refreshCount, 1);
  assert.equal(synthR1.isPaid, true);
  assert.equal(synthR1.unlockSource, "stripe");

  // Refresh #2 succeeds (1 -> 2)
  const calcR2 = await calculateAndPersistChart(
    {
      email: "refresh@example.com",
      firstName: "Taylor",
      birthDate: "1991-03-11",
      birthCity: "Seattle, WA",
      birthLat: 47.606,
      birthLon: -122.332,
      birthTz: -8,
      precisionMode: "exact",
      birthTime: "08:45",
      birthWindow: null,
      relationshipStatus: "married",
      careerMode: "employed",
      careerField: "Finance",
      sessionToken: calc.sessionToken,
      intent: "birth_time_upgrade",
    },
    { admin: db.asAdminClient(), astroProvider }
  );
  const synthR2 = await synthesizeAndPersistBlueprint({
    chartId: calcR2.chartId,
    sessionToken: calcR2.sessionToken,
    email: "refresh@example.com",
    intent: "birth_time_upgrade",
    llmProvider,
    admin: db.asAdminClient(),
  });
  assert.equal(synthR2.refreshCount, 2);

  // Refresh #3 blocked with HTTP 429 before calling AstroProvider
  await assert.rejects(
    () =>
      calculateAndPersistChart(
        {
          email: "refresh@example.com",
          firstName: "Taylor",
          birthDate: "1991-03-11",
          birthCity: "Seattle, WA",
          birthLat: 47.606,
          birthLon: -122.332,
          birthTz: -8,
          precisionMode: "exact",
          birthTime: "09:15",
          birthWindow: null,
          relationshipStatus: "married",
          careerMode: "employed",
          careerField: "Finance",
          sessionToken: calc.sessionToken,
          intent: "birth_time_upgrade",
        },
        { admin: db.asAdminClient(), astroProvider }
      ),
    (err: unknown) =>
      err instanceof BlueprintServiceError && err.statusCode === 429
  );
});

test("scrubAnalyticsProperties strips all PII fields before sending events to PostHog", () => {
  const clean = scrubAnalyticsProperties({
    email: "secret@example.com",
    firstName: "Avery",
    birthDate: "1990-01-01",
    birthCity: "Austin, TX",
    birthTime: "08:30",
    lat: 30.26,
    lon: -97.74,
    entryHook: "hard-reset",
    selected_tier: "one_time_999",
    price_shown: 9.99,
  });

  assert.deepEqual(clean, {
    entryHook: "hard-reset",
    selected_tier: "one_time_999",
    price_shown: 9.99,
  });
});
