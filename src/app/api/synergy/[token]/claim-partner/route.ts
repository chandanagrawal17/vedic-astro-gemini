import { NextRequest, NextResponse } from "next/server";
import { enforceRateLimitAsync } from "@/lib/rateLimit";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import {
  claimSynergyPartnerAccount,
  SynergyServiceError,
} from "@/lib/supabase/synergySession";

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ token: string }> }
) {
  const rateLimited = await enforceRateLimitAsync(req, {
    namespace: "synergy_claim_partner",
    limit: 15,
    windowMs: 60 * 60 * 1000,
  });
  if (rateLimited) return rateLimited;

  try {
    const { token } = await context.params;
    const supabase = await createSupabaseServerClient();
    const { data } = await supabase.auth.getUser();

    if (!data.user) {
      return NextResponse.json(
        { error: "Please sign in to link your Personal Blueprint account." },
        { status: 401 }
      );
    }

    const result = await claimSynergyPartnerAccount({
      shareToken: token,
      userId: data.user.id,
      userEmail: data.user.email ?? null,
    });

    return NextResponse.json(result, { status: 200 });
  } catch (err) {
    if (err instanceof SynergyServiceError) {
      return NextResponse.json(
        { error: err.message },
        { status: err.statusCode }
      );
    }

    console.error("[POST /api/synergy/[token]/claim-partner] Error:", err);
    return NextResponse.json(
      { error: "Unable to link your Synergy profile right now." },
      { status: 500 }
    );
  }
}
