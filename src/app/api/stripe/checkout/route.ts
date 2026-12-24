import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { createStripeCheckoutSession } from "@/lib/payments/stripeService";
import { enforceRateLimit } from "@/lib/rateLimit";
import { BlueprintServiceError } from "@/lib/supabase/blueprintSession";
import { createSupabaseServerClient } from "@/lib/supabase/server";

const CheckoutRequestSchema = z.object({
  chartId: z.string().trim().min(4).max(128),
  sessionToken: z.string().trim().min(4).max(128).optional(),
  tier: z
    .enum(["one_time_19", "annual_39", "one_time_999", "forecast_monthly_599"])
    .default("one_time_999"),
  returnTab: z.enum(["career", "love", "eras", "today"]).optional(),
});

export async function POST(req: NextRequest) {
  const rateLimited = enforceRateLimit(req, {
    namespace: "stripe_checkout",
    limit: 15,
    windowMs: 60 * 60 * 1000,
  });
  if (rateLimited) return rateLimited;

  try {
    const rawBody = await req.json().catch(() => null);
    const parsed = CheckoutRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "Invalid Stripe checkout payload.",
          details: parsed.error.flatten(),
        },
        { status: 400 }
      );
    }

    const sessionToken =
      parsed.data.sessionToken ??
      req.cookies.get("pb_session_token")?.value ??
      req.headers.get("x-session-token") ??
      null;

    let userId: string | null = null;
    let userEmail: string | null = null;
    try {
      const supabase = await createSupabaseServerClient();
      const { data } = await supabase.auth.getUser();
      userId = data.user?.id ?? null;
      userEmail = data.user?.email ?? null;
    } catch {
      // Anonymous checkout authorized by matching pb_session_token cookie/body
    }

    const result = await createStripeCheckoutSession({
      chartIdOrToken: parsed.data.chartId,
      tier: parsed.data.tier,
      origin: req.nextUrl.origin,
      userId,
      userEmail,
      sessionToken,
      returnTab: parsed.data.returnTab ?? null,
    });

    return NextResponse.json(result, { status: 200 });
  } catch (err) {
    if (err instanceof BlueprintServiceError) {
      return NextResponse.json(
        { error: err.message },
        { status: err.statusCode }
      );
    }

    console.error("[POST /api/stripe/checkout] Error:", err);
    return NextResponse.json(
      { error: "Unable to start Stripe Checkout right now." },
      { status: 500 }
    );
  }
}
