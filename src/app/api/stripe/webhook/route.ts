import { NextRequest, NextResponse } from "next/server";
import {
  handleStripeWebhookEvent,
  verifyAndConstructStripeEvent,
} from "@/lib/payments/stripeService";
import { BlueprintServiceError } from "@/lib/supabase/blueprintSession";

export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  try {
    const rawBody = await req.text();
    const signature = req.headers.get("stripe-signature");

    const event = verifyAndConstructStripeEvent(rawBody, signature);
    const result = await handleStripeWebhookEvent(event, {
      origin: req.nextUrl.origin,
    });

    return NextResponse.json({ received: true, ...result }, { status: 200 });
  } catch (err) {
    if (err instanceof BlueprintServiceError) {
      return NextResponse.json(
        { error: err.message },
        { status: err.statusCode }
      );
    }

    console.error("[POST /api/stripe/webhook] Error:", err);
    return NextResponse.json(
      { error: "Webhook processing failed." },
      { status: 500 }
    );
  }
}
