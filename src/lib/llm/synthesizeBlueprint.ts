import {
  CareerTelemetry,
  computeCareerTelemetry,
  normalizeCareerMode,
  type CanonicalCareerMode,
} from "@/lib/astro/careerEngine";
import {
  computeHardResetTelemetry,
  HardResetTelemetry,
} from "@/lib/astro/hardResetEngine";
import {
  computeRelationshipTelemetry,
  normalizeRelationshipStatus,
  RelationshipTelemetry,
} from "@/lib/astro/relationshipEngine";
import { matchChartRules } from "@/lib/astro/ruleMatcher";
import { NormalizedChartJson } from "@/lib/astro/types";
import {
  RelationshipDeepDivePayload,
  RelationshipOnlyPayload,
  RelationshipOnlySchema,
  RelationshipProofPayload,
  SynthesizedBlueprintPayload,
  SynthesizedBlueprintSchema,
} from "@/lib/llm/blueprintSchema";
import { getLlmProvider } from "@/lib/llm/geminiProvider";
import {
  auditBlueprintOutput,
  auditRelationshipOnlyOutput,
  BlueprintGuardrailError,
  GuardrailAuditResult,
} from "@/lib/llm/guardrails";
import { buildCareerPromptSection } from "@/lib/llm/prompts/careerPrompt";
import { buildHardResetPromptSection } from "@/lib/llm/prompts/hardResetPrompt";
import { buildRelationshipPromptSection } from "@/lib/llm/prompts/relationshipPrompt";
import { LlmProvider } from "@/lib/llm/provider";
import {
  buildMentorSystemPrompt,
  ELDER_MENTOR_VOICE_V1,
  loadActiveVoiceProfile,
  type VoiceProfile,
} from "@/lib/llm/voiceProfile";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  CanonicalRelationshipStatus,
  CareerMode,
  RelationshipStatus,
} from "@/lib/types/blueprint";

export const FIRST_NAME_PLACEHOLDER = "{{FIRST_NAME}}";

export interface BlueprintUserProfileContext {
  firstName: string;
  dobIso?: string | null;
  relationshipStatus: RelationshipStatus;
  careerMode: CareerMode;
  careerField: string;
}

export interface SynthesizeBlueprintInput {
  normalizedChart: NormalizedChartJson;
  profile: BlueprintUserProfileContext;
  referenceDate?: Date;
  /** Optional whole-sign house of today's transiting Moon (1–12) for bandwidth guidance. */
  transitMoonHouse?: number;
  voiceProfile?: VoiceProfile;
  admin?: Pick<SupabaseClient, "from"> | null;
}

export interface SynthesizeBlueprintResult {
  payload: SynthesizedBlueprintPayload;
  modelVersion: string;
  llmCallsMade: number;
  repairedAfterAudit: boolean;
}

const RELATIONSHIP_LABELS: Record<RelationshipStatus, string> = {
  married: "Married",
  dating: "Dating Someone",
  relationship: "In a Relationship",
  single: "Single",
  shifting: "Navigating a Shift",
};

const CAREER_MODE_LABELS: Record<CanonicalCareerMode, string> = {
  employed: "Employed (9–5 Day Job)",
  employed_hybrid: "9–5 + Building on the Side",
  founder: "Founder / Business Owner",
  freelance_hybrid: "Freelance / Consulting",
  in_transition: "Between Roles / Exploring",
};

function summarizeDivisionalChart(
  chartObj: Record<string, unknown> | null
): unknown {
  if (!chartObj) return null;
  const summary: Record<string, unknown> = {};
  for (let i = 0; i <= 12; i++) {
    const entry = chartObj[String(i)];
    if (!entry || typeof entry !== "object") continue;
    const p = entry as Record<string, unknown>;
    const key = String(p.full_name ?? p.name ?? i);
    summary[key] = {
      zodiac: p.zodiac ?? null,
      house: p.house ?? null,
      retro: Boolean(p.retro),
    };
  }
  if (Object.keys(summary).length > 0) {
    return summary;
  }
  return Object.fromEntries(Object.entries(chartObj).slice(0, 14));
}

function computeTelemetryBundle(input: SynthesizeBlueprintInput): {
  hardResetTelemetry: HardResetTelemetry;
  careerTelemetry: CareerTelemetry;
  relationshipTelemetry: RelationshipTelemetry;
  canonicalCareerMode: CanonicalCareerMode;
  canonicalRelationshipStatus: CanonicalRelationshipStatus;
} {
  const canonicalCareerMode = normalizeCareerMode(input.profile.careerMode);
  const canonicalRelationshipStatus = normalizeRelationshipStatus(
    input.profile.relationshipStatus
  );
  const refDate = input.referenceDate ?? new Date();

  const hardResetTelemetry = computeHardResetTelemetry(
    input.normalizedChart,
    {
      firstName: FIRST_NAME_PLACEHOLDER,
      dobIso: input.profile.dobIso,
      relationshipStatus: canonicalRelationshipStatus,
      careerMode: canonicalCareerMode,
      careerField: input.profile.careerField,
    },
    input.normalizedChart.precisionMode,
    refDate
  );

  const careerTelemetry = computeCareerTelemetry(
    input.normalizedChart,
    {
      firstName: FIRST_NAME_PLACEHOLDER,
      careerMode: canonicalCareerMode,
      careerField: input.profile.careerField,
    },
    input.normalizedChart.precisionMode,
    refDate
  );

  const relationshipTelemetry = computeRelationshipTelemetry(
    input.normalizedChart,
    {
      firstName: FIRST_NAME_PLACEHOLDER,
      relationshipStatus: canonicalRelationshipStatus,
    },
    input.normalizedChart.precisionMode,
    refDate
  );

  return {
    hardResetTelemetry,
    careerTelemetry,
    relationshipTelemetry,
    canonicalCareerMode,
    canonicalRelationshipStatus,
  };
}

/**
 * Builds the zero-PII prompt payload sent to Gemini.
 * Strips email and replaces firstName with the literal {{FIRST_NAME}} placeholder.
 * Includes server-only deterministic telemetry for Hook #1 (Hard Reset), Hook #2 (Relationship), and Hook #3 (Career).
 */
export function buildChartSignalPayload(
  input: SynthesizeBlueprintInput,
  telemetryOverride?: {
    hardResetTelemetry: HardResetTelemetry;
    careerTelemetry: CareerTelemetry;
    relationshipTelemetry: RelationshipTelemetry;
    canonicalCareerMode: CanonicalCareerMode;
    canonicalRelationshipStatus: CanonicalRelationshipStatus;
  }
) {
  const { normalizedChart, profile } = input;
  const {
    hardResetTelemetry,
    careerTelemetry,
    relationshipTelemetry,
    canonicalCareerMode,
    canonicalRelationshipStatus,
  } = telemetryOverride ?? computeTelemetryBundle(input);
  const isExact = normalizedChart.precisionMode === "exact";

  return {
    userProfile: {
      firstName: FIRST_NAME_PLACEHOLDER,
      relationshipStatus: canonicalRelationshipStatus,
      relationshipLabel: RELATIONSHIP_LABELS[canonicalRelationshipStatus],
      careerMode: canonicalCareerMode,
      careerModeLabel: CAREER_MODE_LABELS[canonicalCareerMode],
      careerField: profile.careerField.trim() || "(not specified)",
    },
    precisionContext: {
      precisionMode: normalizedChart.precisionMode,
      isExactBirthTime: isExact,
      moonBoundaryFlag: normalizedChart.moonBoundaryFlag,
    },
    hardResetTelemetry,
    relationshipTelemetry,
    careerTelemetry,
    // Deterministic rulebook grounding (zero PII: name is never passed; DOB only yields a 1–9 digit).
    matchedKnowledgeContext: matchChartRules(normalizedChart, {
      dob: profile.dobIso ?? undefined,
      transitMoonHouse: input.transitMoonHouse,
    }),
    exactAnchorsToPreserveVerbatim: {
      hardResetPrimaryYearRange:
        hardResetTelemetry.selected_chapters[0]?.year_range ??
        normalizedChart.hardResetWindow.dateRange,
      hardResetSecondaryYearRange:
        hardResetTelemetry.selected_chapters[1]?.year_range ??
        normalizedChart.hardResetWindow.dateRange,
      hardResetNextPressureMonthRange:
        hardResetTelemetry.upcoming_prep_window.month_range,
      relationshipStatus: canonicalRelationshipStatus,
      relationshipPastLoveYearRange:
        relationshipTelemetry.freeLayerSignals.pastLoveShift.yearRange,
      relationshipLockedTimingYearLabel:
        relationshipTelemetry.freeLayerSignals.lockedTimingYearLabel,
      relationshipUpcomingWindows:
        relationshipTelemetry.paidLayerSignals.forward12mTiming.upcomingWindows.map(
          (w) => ({ id: w.id, monthRange: w.monthRange })
        ),
      careerCurrentPathFitScore: careerTelemetry.scores.current_path_fit_score,
      careerPathScores: {
        day_job: careerTelemetry.scores.day_job_score,
        going_solo: careerTelemetry.scores.going_solo_score,
        hybrid_side_build: careerTelemetry.scores.hybrid_side_build_score,
      },
      careerTimingYearLabel:
        careerTelemetry.forward_12m_timing.timing_year_label,
      era1DateRange: normalizedChart.eras.era1.dateRange,
      era2DateRange: normalizedChart.eras.era2.dateRange,
      era3DateRange: normalizedChart.eras.era3.dateRange,
      era3PercentComplete: normalizedChart.eras.era3.percentComplete ?? 50,
      era4DateRange: normalizedChart.eras.era4.dateRange,
    },
    internalCalculationSignals: {
      corePlacements: {
        ascendant: isExact ? normalizedChart.corePlacements.ascendant : null,
        moon: normalizedChart.corePlacements.moon,
        sun: normalizedChart.corePlacements.sun,
        planets: normalizedChart.corePlacements.planets.map((p) => ({
          name: p.name,
          zodiac: p.zodiac,
          house: isExact ? p.house : null,
          nakshatra: p.nakshatra,
          nakshatraPada: p.nakshatraPada,
          retro: p.retro,
        })),
      },
      divisionalChartsIncluded: isExact && normalizedChart.divisionalChartsIncluded,
      divisionalCharts: isExact
        ? {
            D9: summarizeDivisionalChart(normalizedChart.divisionalCharts.D9),
            D10: summarizeDivisionalChart(normalizedChart.divisionalCharts.D10),
            D30: summarizeDivisionalChart(normalizedChart.divisionalCharts.D30),
          }
        : null,
      hardResetCycle: normalizedChart.hardResetWindow,
      sadeSatiWindows: normalizedChart.sadeSatiWindows,
      erasSignals: normalizedChart.eras,
      numerology: normalizedChart.numerology,
    },
  };
}

/**
 * Recursively replaces {{FIRST_NAME}} placeholders with the user's real first name
 * strictly on the server after Gemini returns validated, guardrail-clean JSON.
 */
export function interpolateFirstName<T>(value: T, firstName: string): T {
  const safeName = firstName.trim() || "Friend";

  if (typeof value === "string") {
    return value.replace(/\{\{?\s*first_name\s*\}?\}/gi, safeName) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => interpolateFirstName(item, safeName)) as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = interpolateFirstName(v, safeName);
    }
    return out as T;
  }
  return value;
}

function buildSystemPrompt(
  input: SynthesizeBlueprintInput,
  canonicalCareerMode: CanonicalCareerMode,
  canonicalRelationshipStatus: CanonicalRelationshipStatus,
  voiceProfile: VoiceProfile = ELDER_MENTOR_VOICE_V1
): string {
  const { normalizedChart, profile } = input;
  const isExact = normalizedChart.precisionMode === "exact";

  const precisionConstraint = isExact
    ? `PRECISION MODE = "exact":
- Exact birth time is available. You may weave sharp contrasts between internal emotional drive and external leadership perception, career authority dynamics, and partnership durability patterns—always expressed purely in warm, everyday kitchen-table English.`
    : `CRITICAL PRECISION CONSTRAINT (precisionMode = "${normalizedChart.precisionMode}"):
- Exact birth time was NOT provided. You MUST NOT fabricate rising-sign / first-impression perception splits, house-specific career status, or divisional-chart nuances absent from telemetry.
- Anchor all 5 hooks honestly in the provided lunar/solar/natal telemetry and core behavioral archetypes—still expressed in plain human language.${
        normalizedChart.moonBoundaryFlag
          ? "\n- NOTE: Birth occurred on a lunar transition boundary day. Lean more heavily on solar character, macro multi-year cycle shifts, and core number dynamics."
          : ""
      }
- You MUST populate hook_proof_json.upgrade_hint with a warm, friendly 1-sentence note letting the user know that adding their exact birth time later sharpens their timeline and workplace precision for free.`;

  const moduleInstructions = `You are the behavioral synthesis engine for Personal Blueprint, a modern US self-reflection platform ("Ancient pattern intelligence meets modern self-reflection").
Translate the internal pattern calculation signals and deterministic telemetry in the user payload into deeply resonant, compassionate, high-agency behavioral insights across 5 hooks, strictly separated into free proof (hook_proof_json) and paid deep-dive (full_blueprint_json).
Speak directly to the user ("you", using the literal token ${FIRST_NAME_PLACEHOLDER} naturally where helpful—never invent another name).

KNOWLEDGE GROUNDING RULE (matched_knowledge_context):
- Ground all behavioral insights, blind spots, relationship dynamics, career guidance, and physical reset tips in \`matchedKnowledgeContext\` (matched_knowledge_context) and the chart signals (normalized_chart_json → internalCalculationSignals + telemetry). Synthesize them naturally into warm, everyday US kitchen-table mentor language—never copy rule strings verbatim and never leak any banned astrology, Sanskrit, robotic, or clinical terms.
- Use nakshatraTraits (coreImpulse / strength / blindSpot / gunaEmphasis / coreDrive) to sharpen Hook #2 tells and Hook #4 loop naming; planetPatterns + activeHouses for Hook #1 and Hook #3 themes; relationship.coreLenses + compatibilityDimensions + frictionGuardrails for Hook #2 (never treat any single signal as a fixed verdict); wellness.stressSignature + quickMicroAnchor + dailyReset + somaticReset for physical cues and antidote steps; timing.currentChapterTheme + timing.currentChapterDignity.pacingSignal for Hook #5 pacing tone.
- Keys and labels inside matchedKnowledgeContext (e.g. dosha names, guna keys, house numbers, period lords) are INTERNAL ONLY and must never appear in output.
- If numerologyFallback is present (no exact birth time), lean on its theme and growthEdge for core character texture instead of inventing chart detail.

${precisionConstraint}

${buildHardResetPromptSection(FIRST_NAME_PLACEHOLDER)}

${buildRelationshipPromptSection(FIRST_NAME_PLACEHOLDER, canonicalRelationshipStatus)}

${buildCareerPromptSection(FIRST_NAME_PLACEHOLDER, canonicalCareerMode, profile.careerField.trim())}

HOOK #4 — #1 SELF-SABOTAGE LOOP (COMPASSIONATE, SHAME-FREE PATTERN BREAKER):
- Tone: Loving, honest mirror validating the protective intention first before naming the subtle reflex without guilt, shame, or clinical/robotic buzzwords.
- Free tier (\`hook_proof_json.selfSabotage\`): Crisp evocative \`loopName\` (e.g. "The Urgency Loop") + 1 painfully relatable everyday \`symptomSentence\`.
- Paid tier (\`full_blueprint_json.selfSabotage\`): Concrete real-world triggers in love (\`triggerMapLove\`) and career (\`triggerMapCareer\`) + 3 grounded, everyday physical/mental \`antidoteSteps\`.

HOOK #5 — 10-YEAR ARC IN 3 ERAS (WARM EDITORIAL STORYTELLER):
- Tone: Concise, evocative chapter narrative rooted in lived priorities and momentum—zero karma, fate, or cosmic-alignment phrasing. Lead with warm, declarative observations rather than hedging every sentence with "Check whether..." or "See whether...".
- Free tier (\`hook_proof_json.eras\`): Crisp 2–4 word titles (\`era1\`, \`era2\`, \`era3Preview\`) + 1–2 grounded sentences summarizing how each chapter reshaped priorities, preserving \`dateRange\` and \`percentComplete\` verbatim.
- Paid tier (\`full_blueprint_json.eras\`): Concrete behavioral priorities inside \`era3Playbook\` (\`coreMandate\`, \`doubleDown\`, \`eliminate\`) + forward opportunity theme in \`era4Preview\`.

NO FOURTH-WALL / META-SYSTEM PHRASING:
- Never write "supplied score", "supplied fit score", "supplied window", "supplied reflection window", "supplied sequence", "recorded dates", or "provided telemetry". Speak naturally about the user's lived chapters, scores, and timeframes directly.

VERBATIM ANCHORS:
- Preserve all strings and numbers in exactAnchorsToPreserveVerbatim verbatim in their corresponding output fields.
- Hook 5 must set era1.id = "era1", era1.label = "Era 1", era2.id = "era2", era2.label = "Era 2".`;

  return buildMentorSystemPrompt({
    voiceProfile,
    precisionMode: normalizedChart.precisionMode,
    moduleInstructions,
  });
}

function enforceRelationshipAnchors(
  freeRel: RelationshipProofPayload,
  paidRel: RelationshipDeepDivePayload,
  relationshipTelemetry: RelationshipTelemetry
): {
  freeRelationship: RelationshipProofPayload;
  paidRelationship: RelationshipDeepDivePayload;
} {
  const canonicalStatus = relationshipTelemetry.userContext.relationshipStatus;
  const telemetryWindows =
    relationshipTelemetry.paidLayerSignals.forward12mTiming.upcomingWindows;

  const usedRelIds = new Set<string>();
  const pinnedWindows = paidRel.next12Months.tightMonthlyWindows
    .map((win, idx) => {
      const tWin =
        telemetryWindows.find((w) => w.id === win.id && !usedRelIds.has(w.id)) ??
        (telemetryWindows[idx] && !usedRelIds.has(telemetryWindows[idx].id)
          ? telemetryWindows[idx]
          : telemetryWindows.find((w) => !usedRelIds.has(w.id)));
      if (!tWin) return null;
      usedRelIds.add(tWin.id);
      return {
        ...win,
        id: tWin.id,
        monthRange: tWin.monthRange,
      };
    })
    .filter((w): w is NonNullable<typeof w> => w !== null);

  const freeRelationship: RelationshipProofPayload = {
    ...freeRel,
    relationshipStatus: canonicalStatus,
    pastLoveShift: {
      ...freeRel.pastLoveShift,
      yearRange: relationshipTelemetry.freeLayerSignals.pastLoveShift.yearRange,
    },
    lockedTimingYearLabel:
      relationshipTelemetry.freeLayerSignals.lockedTimingYearLabel,
  };

  let paidRelationship: RelationshipDeepDivePayload;
  if (paidRel.relationshipStatus === "single") {
    paidRelationship = {
      ...paidRel,
      relationshipStatus: "single",
      next12Months: {
        ...paidRel.next12Months,
        tightMonthlyWindows: pinnedWindows,
      },
    };
  } else if (paidRel.relationshipStatus === "dating") {
    paidRelationship = {
      ...paidRel,
      relationshipStatus: "dating",
      next12Months: {
        ...paidRel.next12Months,
        tightMonthlyWindows: pinnedWindows,
      },
    };
  } else {
    paidRelationship = {
      ...paidRel,
      relationshipStatus: "married",
      next12Months: {
        ...paidRel.next12Months,
        tightMonthlyWindows: pinnedWindows,
      },
    };
  }

  return { freeRelationship, paidRelationship };
}

function enforceDeterministicAnchors(
  draft: SynthesizedBlueprintPayload,
  input: SynthesizeBlueprintInput,
  hardResetTelemetry: HardResetTelemetry,
  careerTelemetry: CareerTelemetry,
  relationshipTelemetry: RelationshipTelemetry
): SynthesizedBlueprintPayload {
  const { normalizedChart } = input;
  const isExact = normalizedChart.precisionMode === "exact";

  const defaultUpgradeHint =
    "Add your exact birth time anytime to sharpen your workplace perception and monthly timing windows for free.";

  const primaryChapter = hardResetTelemetry.selected_chapters[0];
  const secondaryChapter = hardResetTelemetry.selected_chapters[1];

  const previewItems = draft.hook_proof_json.hardReset.lockedMonthlyTimelineTeaser.previewItems.map(
    (item, idx) => {
      const sourceFp = primaryChapter?.flashpoints[idx];
      return {
        ...item,
        id: sourceFp?.id ?? item.id,
        yearLabel: sourceFp?.year_label ?? item.yearLabel,
      };
    }
  );

  // Ensure deterministic score alignment in paid pathComparison
  const scoreByKey: Record<"day_job" | "going_solo" | "hybrid_side_build", number> = {
    day_job: careerTelemetry.scores.day_job_score,
    going_solo: careerTelemetry.scores.going_solo_score,
    hybrid_side_build: careerTelemetry.scores.hybrid_side_build_score,
  };
  const maxScore = Math.max(
    scoreByKey.day_job,
    scoreByKey.going_solo,
    scoreByKey.hybrid_side_build
  );

  const lockedPathComparison = draft.full_blueprint_json.career.pathComparison.map(
    (item) => {
      const exactScore = scoreByKey[item.pathKey];
      return {
        ...item,
        fitScore: exactScore,
        isRecommended: exactScore === maxScore,
      };
    }
  );

  // Align paid Hard Reset chapters/flashpoints verbatim to telemetry (drop unanchored surplus items)
  const usedChapterIds = new Set<string>();
  const lockedHardResetChapters = draft.full_blueprint_json.hardReset.chapters
    .map((ch, chIdx) => {
      const tCh =
        hardResetTelemetry.selected_chapters.find(
          (c) => c.chapter_id === ch.chapterId && !usedChapterIds.has(c.chapter_id)
        ) ??
        (hardResetTelemetry.selected_chapters[chIdx] &&
        !usedChapterIds.has(hardResetTelemetry.selected_chapters[chIdx].chapter_id)
          ? hardResetTelemetry.selected_chapters[chIdx]
          : hardResetTelemetry.selected_chapters.find(
              (c) => !usedChapterIds.has(c.chapter_id)
            ));
      if (!tCh) return null;
      usedChapterIds.add(tCh.chapter_id);

      const usedFpIds = new Set<string>();
      const lockedFlashpoints = ch.flashpoints
        .map((fp, fpIdx) => {
          const tFp =
            tCh.flashpoints.find(
              (f) => f.id === fp.id && !usedFpIds.has(f.id)
            ) ??
            (tCh.flashpoints[fpIdx] && !usedFpIds.has(tCh.flashpoints[fpIdx].id)
              ? tCh.flashpoints[fpIdx]
              : tCh.flashpoints.find((f) => !usedFpIds.has(f.id)));
          if (!tFp) return null;
          usedFpIds.add(tFp.id);
          return {
            ...fp,
            id: tFp.id,
            monthRange: tFp.month_range,
          };
        })
        .filter((fp): fp is NonNullable<typeof fp> => fp !== null);

      return {
        ...ch,
        chapterId: tCh.chapter_id,
        yearRange: tCh.year_range,
        flashpoints: lockedFlashpoints,
      };
    })
    .filter((ch): ch is NonNullable<typeof ch> => ch !== null);

  // Align paid Career tight monthly windows verbatim to telemetry (drop unanchored surplus items)
  const careerWindowsTelemetry =
    careerTelemetry.forward_12m_timing.upcoming_windows;
  const usedCareerWinIds = new Set<string>();
  const lockedCareerWindows =
    draft.full_blueprint_json.career.next12Months.tightMonthlyWindows
      .map((win, idx) => {
        const tWin =
          careerWindowsTelemetry.find(
            (w) => w.id === win.id && !usedCareerWinIds.has(w.id)
          ) ??
          (careerWindowsTelemetry[idx] &&
          !usedCareerWinIds.has(careerWindowsTelemetry[idx].id)
            ? careerWindowsTelemetry[idx]
            : careerWindowsTelemetry.find((w) => !usedCareerWinIds.has(w.id)));
        if (!tWin) return null;
        usedCareerWinIds.add(tWin.id);
        return {
          ...win,
          id: tWin.id,
          monthRange: tWin.month_range,
        };
      })
      .filter((win): win is NonNullable<typeof win> => win !== null);

  const { freeRelationship, paidRelationship } = enforceRelationshipAnchors(
    draft.hook_proof_json.relationship,
    draft.full_blueprint_json.relationship,
    relationshipTelemetry
  );

  return {
    hook_proof_json: {
      ...draft.hook_proof_json,
      hardReset: {
        ...draft.hook_proof_json.hardReset,
        primaryYearRange:
          primaryChapter?.year_range ??
          draft.hook_proof_json.hardReset.primaryYearRange,
        secondaryYearWindow: {
          ...draft.hook_proof_json.hardReset.secondaryYearWindow,
          yearRange:
            secondaryChapter?.year_range ??
            draft.hook_proof_json.hardReset.secondaryYearWindow.yearRange,
        },
        lockedMonthlyTimelineTeaser: {
          ...draft.hook_proof_json.hardReset.lockedMonthlyTimelineTeaser,
          totalLockedFlashpoints: hardResetTelemetry.total_flashpoints_detected,
          lockedChaptersSpan: hardResetTelemetry.locked_chapters_span,
          previewItems,
        },
      },
      relationship: freeRelationship,
      career: {
        ...draft.hook_proof_json.career,
        currentPathFitScore: careerTelemetry.scores.current_path_fit_score,
        lockedTeaser: {
          ...draft.hook_proof_json.career.lockedTeaser,
          alternativeLanesCount:
            careerTelemetry.natal_work_profile.alternative_lanes.length,
          timingYearLabel:
            careerTelemetry.forward_12m_timing.timing_year_label,
        },
      },
      eras: {
        era1: {
          ...draft.hook_proof_json.eras.era1,
          id: "era1",
          label: "Era 1",
          dateRange: normalizedChart.eras.era1.dateRange,
        },
        era2: {
          ...draft.hook_proof_json.eras.era2,
          id: "era2",
          label: "Era 2",
          dateRange: normalizedChart.eras.era2.dateRange,
        },
        era3Preview: {
          ...draft.hook_proof_json.eras.era3Preview,
          dateRange: normalizedChart.eras.era3.dateRange,
          percentComplete:
            normalizedChart.eras.era3.percentComplete ??
            draft.hook_proof_json.eras.era3Preview.percentComplete,
        },
      },
      upgrade_hint: isExact
        ? null
        : draft.hook_proof_json.upgrade_hint?.trim() || defaultUpgradeHint,
    },
    full_blueprint_json: {
      ...draft.full_blueprint_json,
      hardReset: {
        ...draft.full_blueprint_json.hardReset,
        chapters: lockedHardResetChapters,
        nextPressureWindow: {
          ...draft.full_blueprint_json.hardReset.nextPressureWindow,
          monthRange: hardResetTelemetry.upcoming_prep_window.month_range,
        },
      },
      relationship: paidRelationship,
      career: {
        ...draft.full_blueprint_json.career,
        pathComparison: lockedPathComparison,
        next12Months: {
          ...draft.full_blueprint_json.career.next12Months,
          tightMonthlyWindows: lockedCareerWindows,
        },
      },
      eras: {
        ...draft.full_blueprint_json.eras,
        era4Preview: {
          ...draft.full_blueprint_json.eras.era4Preview,
          dateRange: normalizedChart.eras.era4.dateRange,
        },
      },
    },
  };
}

function buildRepairSystemPrompt(
  baseSystemPrompt: string,
  audit: GuardrailAuditResult
): string {
  return `${baseSystemPrompt}

REPAIR INSTRUCTION:
Your previous draft violated the strict Content, Tone, or Two-Tier Monetization Guardrail.
Flagged terms/issues: ${audit.flaggedTerms.join(", ")}
Specific violations:
${audit.violations
  .map((v) => `- [${v.category}] At "${v.path}": found "${v.term}" inside "...${v.snippet}..."`)
  .join("\n")}

Rewrite ONLY the offending sentences into warm, plain-English modern behavioral guidance.
- Remove ALL astrology/Sanskrit/numerology terms, fatalistic/clinical words, horoscope clichés, and corporate buzzwords.
- Remove ALL month names, seasons, and paid career path percentages from the FREE \`hook_proof_json\` tier while preserving concrete real-life meaning.
- Preserve all exact telemetry dates, scores, branch values, ${FIRST_NAME_PLACEHOLDER} tokens, and JSON structure identically.`;
}

export async function synthesizeBlueprint(
  input: SynthesizeBlueprintInput,
  provider: LlmProvider = getLlmProvider()
): Promise<SynthesizeBlueprintResult> {
  const voiceProfile =
    input.voiceProfile ?? (await loadActiveVoiceProfile(input.admin));
  const telemetry = computeTelemetryBundle(input);
  const systemPrompt = buildSystemPrompt(
    input,
    telemetry.canonicalCareerMode,
    telemetry.canonicalRelationshipStatus,
    voiceProfile
  );
  const userPayload = buildChartSignalPayload(input, telemetry);

  let llmCallsMade = 0;
  let repairedAfterAudit = false;

  llmCallsMade += 1;
  const rawDraft = await provider.generateStructuredJson(
    systemPrompt,
    userPayload,
    SynthesizedBlueprintSchema,
    { temperature: 0.35 }
  );

  let finalPayload = enforceDeterministicAnchors(
    rawDraft,
    input,
    telemetry.hardResetTelemetry,
    telemetry.careerTelemetry,
    telemetry.relationshipTelemetry
  );
  let audit = auditBlueprintOutput(finalPayload, {
    hardResetTelemetry: telemetry.hardResetTelemetry,
    careerTelemetry: telemetry.careerTelemetry,
    relationshipTelemetry: telemetry.relationshipTelemetry,
  });

  if (!audit.passed) {
    console.warn(
      "[synthesizeBlueprint] Guardrail flagged terms on pass 1:",
      audit.flaggedTerms
    );

    repairedAfterAudit = true;
    llmCallsMade += 1;

    const repairSystemPrompt = buildRepairSystemPrompt(systemPrompt, audit);
    const repairedDraft = await provider.generateStructuredJson(
      repairSystemPrompt,
      {
        originalContext: userPayload,
        draftToRepair: finalPayload,
        flaggedTerms: audit.flaggedTerms,
        violations: audit.violations,
      },
      SynthesizedBlueprintSchema,
      { temperature: 0.25 }
    );

    finalPayload = enforceDeterministicAnchors(
      repairedDraft,
      input,
      telemetry.hardResetTelemetry,
      telemetry.careerTelemetry,
      telemetry.relationshipTelemetry
    );
    audit = auditBlueprintOutput(finalPayload, {
      hardResetTelemetry: telemetry.hardResetTelemetry,
      careerTelemetry: telemetry.careerTelemetry,
      relationshipTelemetry: telemetry.relationshipTelemetry,
    });

    if (!audit.passed) {
      console.error(
        "[synthesizeBlueprint] Guardrail failed after retry. Exact flagged terms:",
        audit.flaggedTerms,
        audit.violations
      );
      throw new BlueprintGuardrailError(
        `Blueprint output failed content guardrail after retry (flagged: ${audit.flaggedTerms.join(", ")}).`,
        audit.violations,
        audit.flaggedTerms
      );
    }
  }

  // Restore user's actual firstName server-side after validation + guardrail pass
  finalPayload = interpolateFirstName(finalPayload, input.profile.firstName);

  return {
    payload: finalPayload,
    modelVersion: provider.modelName,
    llmCallsMade,
    repairedAfterAudit,
  };
}

export interface SynthesizeRelationshipOnlyResult {
  hookProofRelationship: RelationshipProofPayload;
  fullBlueprintRelationship: RelationshipDeepDivePayload;
  modelVersion: string;
  llmCallsMade: number;
  repairedAfterAudit: boolean;
}

/**
 * Re-synthesizes ONLY Hook #2 (Relationship Mirror) when a user updates their relationship status,
 * preserving Hard Reset, Career, Eras, and Self-Sabotage verbatim.
 */
export async function synthesizeRelationshipOnly(
  input: {
    normalizedChart: NormalizedChartJson;
    firstName: string;
    relationshipStatus: RelationshipStatus;
    referenceDate?: Date;
    voiceProfile?: VoiceProfile;
    admin?: Pick<SupabaseClient, "from"> | null;
  },
  provider: LlmProvider = getLlmProvider()
): Promise<SynthesizeRelationshipOnlyResult> {
  const voiceProfile =
    input.voiceProfile ?? (await loadActiveVoiceProfile(input.admin));
  const canonicalStatus = normalizeRelationshipStatus(input.relationshipStatus);
  const relationshipTelemetry = computeRelationshipTelemetry(
    input.normalizedChart,
    {
      firstName: FIRST_NAME_PLACEHOLDER,
      relationshipStatus: canonicalStatus,
    },
    input.normalizedChart.precisionMode,
    input.referenceDate ?? new Date()
  );

  const systemPrompt = buildMentorSystemPrompt({
    voiceProfile,
    precisionMode: input.normalizedChart.precisionMode,
    moduleInstructions: `You are translating \`relationshipTelemetry\` and \`matchedKnowledgeContext\` into \`hookProofRelationship\` (FREE) and \`fullBlueprintRelationship\` (PAID) using the literal placeholder ${FIRST_NAME_PLACEHOLDER} for the user's name.
KNOWLEDGE GROUNDING RULE: Ground all behavioral insights, blind spots, relationship dynamics, and physical reset tips in \`matchedKnowledgeContext\` (including \`relationship.compatibilityDimensions\` and \`wellness.quickMicroAnchor\`) and \`relationshipTelemetry\`. Synthesize them naturally into warm, everyday US kitchen-table mentor language—never copy rule strings verbatim and never leak any banned astrology, Sanskrit, robotic, or clinical terms.
${buildRelationshipPromptSection(FIRST_NAME_PLACEHOLDER, canonicalStatus)}`,
  });

  const userPayload = {
    firstName: FIRST_NAME_PLACEHOLDER,
    relationshipStatus: canonicalStatus,
    relationshipTelemetry,
    matchedKnowledgeContext: matchChartRules(input.normalizedChart),
  };

  let llmCallsMade = 1;
  let repairedAfterAudit = false;

  const rawDraft: RelationshipOnlyPayload = await provider.generateStructuredJson(
    systemPrompt,
    userPayload,
    RelationshipOnlySchema,
    { temperature: 0.4 }
  );

  let anchored = enforceRelationshipAnchors(
    rawDraft.hookProofRelationship,
    rawDraft.fullBlueprintRelationship,
    relationshipTelemetry
  );

  let audit = auditRelationshipOnlyOutput(
    {
      hookProofRelationship: anchored.freeRelationship,
      fullBlueprintRelationship: anchored.paidRelationship,
    },
    relationshipTelemetry
  );

  if (!audit.passed) {
    repairedAfterAudit = true;
    llmCallsMade += 1;

    const repairSystemPrompt = buildRepairSystemPrompt(systemPrompt, audit);
    const repairedDraft = await provider.generateStructuredJson(
      repairSystemPrompt,
      {
        originalContext: userPayload,
        draftToRepair: {
          hookProofRelationship: anchored.freeRelationship,
          fullBlueprintRelationship: anchored.paidRelationship,
        },
        flaggedTerms: audit.flaggedTerms,
        violations: audit.violations,
      },
      RelationshipOnlySchema,
      { temperature: 0.25 }
    );

    anchored = enforceRelationshipAnchors(
      repairedDraft.hookProofRelationship,
      repairedDraft.fullBlueprintRelationship,
      relationshipTelemetry
    );

    audit = auditRelationshipOnlyOutput(
      {
        hookProofRelationship: anchored.freeRelationship,
        fullBlueprintRelationship: anchored.paidRelationship,
      },
      relationshipTelemetry
    );

    if (!audit.passed) {
      throw new BlueprintGuardrailError(
        `Relationship Mirror synthesis failed content guardrail after retry (flagged: ${audit.flaggedTerms.join(", ")}).`,
        audit.violations,
        audit.flaggedTerms
      );
    }
  }

  return {
    hookProofRelationship: interpolateFirstName(
      anchored.freeRelationship,
      input.firstName
    ),
    fullBlueprintRelationship: interpolateFirstName(
      anchored.paidRelationship,
      input.firstName
    ),
    modelVersion: provider.modelName,
    llmCallsMade,
    repairedAfterAudit,
  };
}
