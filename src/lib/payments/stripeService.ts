import Stripe from "stripe";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  normalizeEmail,
  normalizeOptionalEmail,
} from "@/lib/cache/blueprintCache";
import {
  buildBlueprintUnlockedEmail,
  sendBlueprintEmail,
  SendEmailResult,
} from "@/lib/email/resend";
import { readCleanEnv } from "@/lib/env";
import { logFunnelEvent } from "@/lib/funnel/events";
import { isForecastTier } from "@/lib/payments/provider";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";
import {
  assertOwnership,
  BlueprintServiceError,
  findNatalChart,
} from "@/lib/supabase/blueprintSession";
import { EntryHook, UnlockTier } from "@/lib/types/blueprint";

export interface StripeClientLike {
  checkout: {
    sessions: {
      create: (
        params: Stripe.Checkout.SessionCreateParams
      ) => Promise<{ id: string; url: string | null }>;
    };
  };
  webhooks: {
    constructEvent: (
      payload: string | Buffer,
      header: string,
      secret: string
    ) => Stripe.Event;
  };
}

let cachedStripeClient: Stripe | null = null;

export function getStripeClient(): StripeClientLike {
  const secretKey = readCleanEnv("STRIPE_SECRET_KEY");
  if (!secretKey) {
    throw new BlueprintServiceError(
      "Stripe is not configured on this server (missing STRIPE_SECRET_KEY).",
      503
    );
  }
  if (!cachedStripeClient) {
    cachedStripeClient = new Stripe(secretKey);
  }
  return cachedStripeClient;
}

export interface CreateStripeCheckoutParams {
  chartIdOrToken: string;
  tier: UnlockTier;
  origin: string;
  userId?: string | null;
  userEmail?: string | null;
  sessionToken?: string | null;
  returnTab?: "career" | "love" | "eras" | "today" | null;
  admin?: Pick<SupabaseClient, "from">;
  stripeClient?: StripeClientLike;
}

export interface CreateStripeCheckoutResult {
  checkoutUrl: string;
  checkoutSessionId: string;
  chartId: string;
  tier: UnlockTier;
  mode: "payment" | "subscription";
}

function buildLineItem(tier: UnlockTier): {
  mode: "payment" | "subscription";
  lineItem: Stripe.Checkout.SessionCreateParams.LineItem;
  priceAmountDollars: number;
} {
  if (isForecastTier(tier)) {
    const priceId = readCleanEnv("STRIPE_PRICE_FORECAST_MONTHLY");
    return {
      mode: "subscription",
      priceAmountDollars: 5.99,
      lineItem: priceId
        ? { price: priceId, quantity: 1 }
        : {
            price_data: {
              currency: "usd",
              unit_amount: 599,
              recurring: { interval: "month" },
              product_data: {
                name: "Personal Blueprint + 12-Month Forecast",
                description:
                  "Full Personal Blueprint plus tight 1-to-3-month Career & Love forecast windows ahead.",
              },
            },
            quantity: 1,
          },
    };
  }

  const priceId = readCleanEnv("STRIPE_PRICE_BLUEPRINT_ONETIME");
  return {
    mode: "payment",
    priceAmountDollars: 9.99,
    lineItem: priceId
      ? { price: priceId, quantity: 1 }
      : {
          price_data: {
            currency: "usd",
            unit_amount: 999,
            product_data: {
              name: "Personal Blueprint — Full Unlock",
              description:
                "Lifetime access to all 5 behavioral modules, Daily Command Center, and Personal Nature.",
            },
          },
          quantity: 1,
        },
  };
}

export async function createStripeCheckoutSession(
  params: CreateStripeCheckoutParams
): Promise<CreateStripeCheckoutResult> {
  const admin = params.admin ?? getSupabaseAdminClient();
  const stripe = params.stripeClient ?? getStripeClient();

  const chart = await findNatalChart(params.chartIdOrToken, admin);
  if (!chart) {
    throw new BlueprintServiceError("Blueprint chart not found.", 404);
  }

  assertOwnership(chart, params.userId, params.sessionToken, params.userEmail);

  const { data: bp, error: bpErr } = await admin
    .from("blueprints")
    .select("id, email, entry_hook, is_paid, forecast_subscription_active")
    .eq("chart_id", chart.id)
    .maybeSingle<{
      id: string;
      email: string | null;
      entry_hook: EntryHook | null;
      is_paid: boolean;
      forecast_subscription_active?: boolean | null;
    }>();

  if (bpErr) {
    throw new BlueprintServiceError(
      bpErr.message || "Failed to look up Blueprint.",
      500
    );
  }
  if (!bp) {
    throw new BlueprintServiceError(
      "Blueprint has not been synthesized yet.",
      404
    );
  }

  const normalizedTier: UnlockTier = isForecastTier(params.tier)
    ? "forecast_monthly_599"
    : "one_time_999";

  const { mode, lineItem, priceAmountDollars } = buildLineItem(normalizedTier);
  const customerEmail = normalizeOptionalEmail(
    params.userEmail ?? chart.email ?? bp.email
  );
  const cleanOrigin = params.origin.replace(/\/+$/, "");
  const tabQuery = params.returnTab
    ? `&tab=${encodeURIComponent(params.returnTab)}`
    : "";
  const successUrl = `${cleanOrigin}/blueprint?session=${encodeURIComponent(
    chart.session_token
  )}&checkout=success${tabQuery}`;
  const cancelUrl = `${cleanOrigin}/unlock/${encodeURIComponent(
    chart.session_token
  )}?checkout=cancelled`;

  const metadata: Record<string, string> = {
    chartId: chart.id,
    blueprintId: bp.id,
    sessionToken: chart.session_token,
    tier: normalizedTier,
  };
  if (params.userId ?? chart.user_id) {
    metadata.userId = (params.userId ?? chart.user_id)!;
  }

  const checkoutSession = await stripe.checkout.sessions.create({
    mode,
    line_items: [lineItem],
    success_url: successUrl,
    cancel_url: cancelUrl,
    customer_email: customerEmail ?? undefined,
    client_reference_id: chart.id,
    metadata,
    ...(mode === "subscription"
      ? {
          subscription_data: {
            metadata,
          },
        }
      : {}),
  });

  if (!checkoutSession.url) {
    throw new BlueprintServiceError(
      "Stripe Checkout session did not return a redirect URL.",
      502
    );
  }

  await logFunnelEvent({
    chartId: chart.id,
    email: customerEmail,
    eventName: "stripe_checkout_started",
    entryHook: bp.entry_hook,
    metadata: {
      tier: normalizedTier,
      mode,
      price_shown: priceAmountDollars,
      checkout_session_id: checkoutSession.id,
    },
    admin,
  });

  return {
    checkoutUrl: checkoutSession.url,
    checkoutSessionId: checkoutSession.id,
    chartId: chart.id,
    tier: normalizedTier,
    mode,
  };
}

export function verifyAndConstructStripeEvent(
  rawBody: string,
  signatureHeader: string | null,
  stripeClient?: StripeClientLike
): Stripe.Event {
  const webhookSecret = readCleanEnv("STRIPE_WEBHOOK_SECRET");
  if (!webhookSecret) {
    throw new BlueprintServiceError(
      "Stripe webhook secret is not configured (missing STRIPE_WEBHOOK_SECRET).",
      503
    );
  }
  if (!signatureHeader) {
    throw new BlueprintServiceError("Missing stripe-signature header.", 400);
  }

  const stripe = stripeClient ?? getStripeClient();
  try {
    return stripe.webhooks.constructEvent(rawBody, signatureHeader, webhookSecret);
  } catch (err) {
    throw new BlueprintServiceError(
      err instanceof Error
        ? `Invalid Stripe webhook signature: ${err.message}`
        : "Invalid Stripe webhook signature.",
      400
    );
  }
}

export interface HandleStripeWebhookResult {
  handled: boolean;
  eventType: string;
  chartId?: string;
  unlocked?: boolean;
  forecastSubscriptionActive?: boolean;
  emailResult?: SendEmailResult | { sent: false; skipped: true; reason: string };
}

export async function handleStripeWebhookEvent(
  event: Stripe.Event,
  deps?: {
    admin?: Pick<SupabaseClient, "from">;
    origin?: string;
    emailFetchFn?: typeof fetch;
  }
): Promise<HandleStripeWebhookResult> {
  const admin = deps?.admin ?? getSupabaseAdminClient();

  if (event.type === "checkout.session.completed") {
    const session = event.data.object as Stripe.Checkout.Session;
    const chartId =
      session.metadata?.chartId || session.client_reference_id || "";
    if (!chartId) {
      return { handled: false, eventType: event.type };
    }

    const rawTier = session.metadata?.tier as UnlockTier | undefined;
    const isSub =
      session.mode === "subscription" || isForecastTier(rawTier);
    const resolvedTier: UnlockTier = isSub
      ? "forecast_monthly_599"
      : rawTier || "one_time_999";

    const { data: bp, error: bpErr } = await admin
      .from("blueprints")
      .select(
        "id, chart_id, email, is_paid, unlock_source, unlocked_at, unlocked_email_sent_at, entry_hook, forecast_subscription_active"
      )
      .eq("chart_id", chartId)
      .maybeSingle<{
        id: string;
        chart_id: string;
        email: string | null;
        is_paid: boolean;
        unlock_source: string | null;
        unlocked_at: string | null;
        unlocked_email_sent_at: string | null;
        entry_hook: EntryHook | null;
        forecast_subscription_active?: boolean | null;
      }>();

    if (bpErr) {
      throw new BlueprintServiceError(
        bpErr.message || "Failed to look up Blueprint for webhook.",
        500
      );
    }
    if (!bp) {
      return { handled: false, eventType: event.type, chartId };
    }

    const { data: chart } = await admin
      .from("natal_charts")
      .select("id, session_token, first_name, email")
      .eq("id", chartId)
      .maybeSingle<{
        id: string;
        session_token: string;
        first_name: string | null;
        email: string | null;
      }>();

    const nowIso = new Date().toISOString();
    const stripeCustomerId =
      typeof session.customer === "string"
        ? session.customer
        : session.customer?.id ?? null;
    const stripeSubscriptionId =
      typeof session.subscription === "string"
        ? session.subscription
        : session.subscription?.id ?? null;

    const nextForecastActive =
      Boolean(bp.forecast_subscription_active) || isSub;

    const { error: updateErr } = await admin
      .from("blueprints")
      .update({
        is_paid: true,
        unlock_source: "stripe",
        unlock_tier: resolvedTier,
        unlocked_at: bp.unlocked_at ?? nowIso,
        stripe_checkout_session_id: session.id,
        stripe_customer_id: stripeCustomerId,
        stripe_subscription_id: stripeSubscriptionId,
        forecast_subscription_active: nextForecastActive,
      })
      .eq("id", bp.id);

    if (updateErr) {
      throw new BlueprintServiceError(
        updateErr.message || "Failed to update Blueprint after Stripe payment.",
        500
      );
    }

    const recipientEmail = normalizeOptionalEmail(
      session.customer_details?.email ??
        session.customer_email ??
        chart?.email ??
        bp.email
    );

    if (!bp.is_paid) {
      await logFunnelEvent({
        chartId,
        email: recipientEmail,
        eventName: "stripe_unlocked",
        entryHook: bp.entry_hook,
        metadata: {
          unlock_tier: resolvedTier,
          stripe_checkout_session_id: session.id,
          amount_total: session.amount_total ?? null,
        },
        admin,
      });
    }

    if (isSub && !bp.forecast_subscription_active) {
      await logFunnelEvent({
        chartId,
        email: recipientEmail,
        eventName: "forecast_subscription_activated",
        entryHook: bp.entry_hook,
        metadata: {
          unlock_tier: resolvedTier,
          stripe_subscription_id: stripeSubscriptionId,
        },
        admin,
      });
    }

    let emailResult:
      | SendEmailResult
      | { sent: false; skipped: true; reason: string } = {
      sent: false,
      skipped: true,
      reason: bp.unlocked_email_sent_at ? "already_sent" : "no_recipient_email",
    };

    if (!bp.unlocked_email_sent_at && recipientEmail && chart) {
      const baseOrigin =
        deps?.origin ||
        readCleanEnv("NEXT_PUBLIC_APP_URL") ||
        "http://localhost:3000";
      const resumeUrl = `${baseOrigin.replace(/\/+$/, "")}/blueprint?session=${encodeURIComponent(
        chart.session_token
      )}`;
      const emailPayload = buildBlueprintUnlockedEmail({
        firstName: chart.first_name || "Friend",
        email: normalizeEmail(recipientEmail),
        resumeUrl,
      });
      emailResult = await sendBlueprintEmail(emailPayload, {
        fetchFn: deps?.emailFetchFn,
      });
      if (emailResult.sent) {
        await admin
          .from("blueprints")
          .update({ unlocked_email_sent_at: new Date().toISOString() })
          .eq("id", bp.id);
      }
    }

    return {
      handled: true,
      eventType: event.type,
      chartId,
      unlocked: true,
      forecastSubscriptionActive: nextForecastActive,
      emailResult,
    };
  }

  if (
    event.type === "customer.subscription.updated" ||
    event.type === "customer.subscription.deleted"
  ) {
    const subscription = event.data.object as Stripe.Subscription;
    const active =
      event.type === "customer.subscription.updated" &&
      (subscription.status === "active" || subscription.status === "trialing");

    const chartIdFromMeta = subscription.metadata?.chartId || null;

    let query = admin
      .from("blueprints")
      .update({
        forecast_subscription_active: active,
        stripe_subscription_id: subscription.id,
      });

    if (chartIdFromMeta) {
      query = query.eq("chart_id", chartIdFromMeta);
    } else {
      query = query.eq("stripe_subscription_id", subscription.id);
    }

    const { data: updated, error: subErr } = await query
      .select("chart_id")
      .maybeSingle<{ chart_id: string }>();

    if (subErr) {
      throw new BlueprintServiceError(
        subErr.message || "Failed to sync Stripe subscription status.",
        500
      );
    }

    return {
      handled: Boolean(updated),
      eventType: event.type,
      chartId: updated?.chart_id ?? chartIdFromMeta ?? undefined,
      forecastSubscriptionActive: active,
    };
  }

  return { handled: false, eventType: event.type };
}
