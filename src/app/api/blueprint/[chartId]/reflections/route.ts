import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { enforceRateLimit } from "@/lib/rateLimit";
import {
  BlueprintServiceError,
  createBlueprintReflection,
  listBlueprintReflections,
} from "@/lib/supabase/blueprintSession";
import { createSupabaseServerClient } from "@/lib/supabase/server";

const CreateReflectionSchema = z.object({
  hookKey: z.enum([
    "hard_reset",
    "relationship",
    "career",
    "self_sabotage",
    "eras",
  ]),
  noteText: z.string().trim().min(1).max(2000),
  sessionToken: z.string().trim().min(4).max(128).optional(),
});

async function resolveAuthUser() {
  try {
    const supabase = await createSupabaseServerClient();
    const { data } = await supabase.auth.getUser();
    return {
      userId: data.user?.id ?? null,
      userEmail: data.user?.email ?? null,
    };
  } catch {
    return { userId: null, userEmail: null };
  }
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ chartId: string }> }
) {
  try {
    const { chartId } = await context.params;
    if (!chartId || chartId === "demo-session") {
      return NextResponse.json({ reflections: [] }, { status: 200 });
    }

    const sessionToken =
      req.nextUrl.searchParams.get("sessionToken") ??
      req.cookies.get("pb_session_token")?.value ??
      req.headers.get("x-session-token") ??
      null;

    const { userId, userEmail } = await resolveAuthUser();
    const reflections = await listBlueprintReflections({
      chartIdOrToken: chartId,
      userId,
      userEmail,
      sessionToken,
    });

    return NextResponse.json({ reflections }, { status: 200 });
  } catch (err) {
    if (err instanceof BlueprintServiceError) {
      return NextResponse.json(
        { error: err.message },
        { status: err.statusCode }
      );
    }
    console.error("[GET /api/blueprint/[chartId]/reflections] Error:", err);
    return NextResponse.json(
      { error: "Unable to load reflections." },
      { status: 500 }
    );
  }
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ chartId: string }> }
) {
  const rateLimited = enforceRateLimit(req, {
    namespace: "blueprint_reflections",
    limit: 30,
    windowMs: 60 * 60 * 1000,
  });
  if (rateLimited) return rateLimited;

  try {
    const { chartId } = await context.params;
    if (!chartId || chartId === "demo-session") {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    const rawBody = await req.json().catch(() => null);
    const parsed = CreateReflectionSchema.safeParse(rawBody);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "Invalid reflection payload.",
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

    const { userId, userEmail } = await resolveAuthUser();
    const reflection = await createBlueprintReflection({
      chartIdOrToken: chartId,
      hookKey: parsed.data.hookKey,
      noteText: parsed.data.noteText,
      userId,
      userEmail,
      sessionToken,
    });

    return NextResponse.json({ reflection }, { status: 201 });
  } catch (err) {
    if (err instanceof BlueprintServiceError) {
      return NextResponse.json(
        { error: err.message },
        { status: err.statusCode }
      );
    }
    console.error("[POST /api/blueprint/[chartId]/reflections] Error:", err);
    return NextResponse.json(
      { error: "Unable to save reflection right now." },
      { status: 500 }
    );
  }
}
