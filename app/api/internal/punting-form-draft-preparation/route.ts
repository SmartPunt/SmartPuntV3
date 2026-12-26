import { NextResponse } from "next/server";
import {
  createHash,
  timingSafeEqual,
} from "node:crypto";
import { createClient } from "@supabase/supabase-js";

import {
  calculateDraftPredictions,
} from "@/lib/actions";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

function response(
  body: Record<string, unknown>,
  status = 200,
) {
  return NextResponse.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
    },
  });
}

export async function POST(request: Request) {
  const secret =
    process.env.SMARTPUNT_V1_AUTOMATION_SECRET;

  if (!secret || secret.length < 32) {
    return response(
      { success: false, error: "Unauthorised" },
      401,
    );
  }

  const suppliedHash = createHash("sha256")
    .update(
      request.headers.get("authorization") ?? "",
    )
    .digest();

  const expectedHash = createHash("sha256")
    .update(`Bearer ${secret}`)
    .digest();

  if (!timingSafeEqual(suppliedHash, expectedHash)) {
    return response(
      { success: false, error: "Unauthorised" },
      401,
    );
  }

  let body;

  try {
    body = await request.json();
  } catch {
    return response(
      { success: false, error: "Invalid JSON" },
      400,
    );
  }

  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    !["draft_preview", "draft_execute"].includes(
      body.mode,
    ) ||
    !Number.isSafeInteger(body.raceId) ||
    body.raceId <= 0
  ) {
    return response(
      {
        success: false,
        error: "Invalid draft preparation request",
      },
      400,
    );
  }

  const execute = body.mode === "draft_execute";

  const mode = execute
    ? "DRAFT_EXECUTE"
    : "DRAFT_PREVIEW";

  const allowedKeys = execute
    ? [
        "mode",
        "raceId",
        "expectedScoringFingerprint",
        "expectedPredictionStateFingerprint",
        "expectedScheduledStart",
        "expectedActiveRunners",
      ]
    : ["mode", "raceId"];

  if (
    Object.keys(body).length !== allowedKeys.length ||
    Object.keys(body).some(
      (key) => !allowedKeys.includes(key),
    )
  ) {
    return response(
      {
        success: false,
        error: "Invalid draft preparation fields",
      },
      400,
    );
  }

  if (
    execute &&
    (
      typeof body.expectedScoringFingerprint !==
        "string" ||
      !/^[a-f0-9]{32}$/.test(
        body.expectedScoringFingerprint,
      ) ||
      typeof body.expectedPredictionStateFingerprint !==
        "string" ||
      !/^[a-f0-9]{32}$/.test(
        body.expectedPredictionStateFingerprint,
      ) ||
      typeof body.expectedScheduledStart !==
        "string" ||
      !Number.isFinite(
        Date.parse(body.expectedScheduledStart),
      ) ||
      Date.parse(body.expectedScheduledStart) <=
        Date.now() ||
      !Number.isSafeInteger(
        body.expectedActiveRunners,
      ) ||
      body.expectedActiveRunners < 2
    )
  ) {
    return response(
      {
        success: false,
        error: "Invalid draft execution approval",
      },
      400,
    );
  }

  if (
    process.env.SMARTPUNT_V1_DRAFT_PREPARATION !==
    "enabled"
  ) {
    return response(
      {
        success: false,
        mode,
        status: "PREPARATION_NOT_ACTIVATED",
        database_writes: 0,
        calculator_recalculations: 0,
        publication_authorised: false,
        execution_authorised: false,
      },
      503,
    );
  }

  if (
    execute &&
    process.env.SMARTPUNT_V1_DRAFT_EXECUTION !==
      "enabled"
  ) {
    return response(
      {
        success: false,
        mode,
        status: "EXECUTION_NOT_ACTIVATED",
        database_writes: 0,
        calculator_recalculations: 0,
        publication_authorised: false,
        execution_authorised: false,
      },
      503,
    );
  }

  const url =
    process.env.NEXT_PUBLIC_SUPABASE_URL;

  const serviceKey =
    process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (
    !url ||
    !serviceKey ||
    url.replace(/\/$/, "") !==
      "https://fmjzbtnvusbzmdwxzxlu.supabase.co"
  ) {
    return response(
      {
        success: false,
        error: "Invalid V1 database configuration",
      },
      503,
    );
  }

  const supabase = createClient(url, serviceKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });

  const startedAt = Date.now();

  let executionAttempted = false;

  try {
    const calculation =
      await calculateDraftPredictions(
        body.raceId,
        secret,
      );

    if (
      calculation.success !== true ||
      calculation.mode !==
        "DRAFT_CALCULATION_ONLY" ||
      calculation.status !==
        "DRAFT_CALCULATION_READY" ||
      calculation.raceId !== body.raceId ||
      calculation.scoringVersion !== "v7.4" ||
      calculation.database_writes !== 0 ||
      calculation.calculator_recalculations !== 1 ||
      calculation.calculator_released !== false ||
      calculation.publication_authorised !== false ||
      calculation.execution_authorised !== false ||
      calculation.calculator_coverage_matches !== true ||
      calculation.power_coverage_matches !== true ||
      !Number.isSafeInteger(
        calculation.active_runner_count,
      ) ||
      calculation.active_runner_count < 2 ||
      !/^[a-f0-9]{32}$/.test(
        calculation.scoring_fingerprint,
      ) ||
      !/^[a-f0-9]{32}$/.test(
        calculation.prediction_state_fingerprint,
      ) ||
      !Array.isArray(
        calculation.calculatorPredictions,
      ) ||
      !Array.isArray(
        calculation.powerRatingPredictions,
      ) ||
      calculation.calculatorPredictions.length !==
        calculation.active_runner_count ||
      calculation.powerRatingPredictions.length !==
        calculation.active_runner_count
    ) {
      throw new Error(
        "Invalid draft calculation result",
      );
    }

    const scheduledStart = Date.parse(
      calculation.scheduled_start_utc,
    );

    if (
      !Number.isFinite(scheduledStart) ||
      Date.now() >= scheduledStart
    ) {
      throw new Error(
        "Draft race schedule is no longer eligible",
      );
    }

    const useScoringCapture =
      process.env.SMARTPUNT_V1_DRAFT_SCORING_CAPTURE_RACE_ID ===
      String(calculation.raceId);

    const capture = calculation.scoringCapture;

    if (
      useScoringCapture &&
      (
        !capture ||
        !Number.isFinite(Date.parse(calculation.calculatedAt)) ||
        Date.parse(calculation.calculatedAt) >= scheduledStart
      )
    ) {
      throw new Error("Missing or invalid pre-race scoring capture");
    }

    // Confirm Calculator condition metadata.

    const expectedConditionDetail =
      `Track condition: ${calculation.track_condition}`;

    for (
      const prediction of
        calculation.calculatorPredictions
    ) {
      const audit = prediction.audit_json as {
        sections?: {
          condition?: {
            details?: unknown;
          };
        };
      } | null;

      const details =
        audit?.sections?.condition?.details;

      if (
        !Array.isArray(details) ||
        !details.includes(expectedConditionDetail)
      ) {
        throw new Error(
          "Calculator condition metadata mismatch",
        );
      }
    }

    const summary = {
      race_id: calculation.raceId,
      meeting_id: calculation.meetingId,
      meeting_date: calculation.meetingDate,
      pf_meeting_id: calculation.pfMeetingId,
      pf_race_id: calculation.pfRaceId,

      scoring_version:
        calculation.scoringVersion,

      scoring_fingerprint:
        calculation.scoring_fingerprint,

      prediction_state_fingerprint:
        calculation.prediction_state_fingerprint,

      scheduled_start:
        calculation.scheduled_start_utc,

      track_condition:
        calculation.track_condition,

      active_runners:
        calculation.active_runner_count,

      calculator_predictions:
        calculation.calculatorPredictions.length,

      power_predictions:
        calculation.powerRatingPredictions.length,

      calculator_recalculations: 1,
      calculator_released: false,
      publication_authorised: false,
    };

    // Preview stops here without saving.

    if (!execute) {
      return response({
        success: true,
        mode,
        status: "DRAFT_PREVIEW_READY",

        ...summary,

        database_writes: 0,
        execution_attempted: false,
        execution_authorised: false,
        reconciliation_required: false,

        elapsedMs: Date.now() - startedAt,
      });
    }

    // Execution must match the approved preview.

    if (
      calculation.scoring_fingerprint !==
        body.expectedScoringFingerprint ||
      calculation.prediction_state_fingerprint !==
        body.expectedPredictionStateFingerprint ||
      scheduledStart !==
        Date.parse(body.expectedScheduledStart) ||
      calculation.active_runner_count !==
        body.expectedActiveRunners
    ) {
      return response(
        {
          success: false,
          mode,
          status: "DRAFT_APPROVAL_CHANGED",
          race_id: body.raceId,
          database_writes: 0,
          calculator_recalculations: 1,
          publication_authorised: false,
          execution_attempted: false,
          execution_authorised: false,
          reconciliation_required: false,
        },
        409,
      );
    }

    if (Date.now() >= scheduledStart) {
      throw new Error(
        "Race started before draft prediction save",
      );
    }

    // Preserve both prediction models and the scoring context
    // in one transaction for the selected pilot race.

    executionAttempted = true;

    const { data: saved, error: saveError } =
      useScoringCapture && capture
        ? await supabase.rpc(
            "smartpunt_save_predictions_with_scoring_inputs",
            {
              p_capture_source: "draft_preparation",
              p_race_id: calculation.raceId,
              p_expected_scoring_fingerprint:
                calculation.scoring_fingerprint,
              p_expected_prediction_state_fingerprint:
                calculation.prediction_state_fingerprint,
              p_scheduled_start:
                calculation.scheduled_start_utc,
              p_scoring_version: calculation.scoringVersion,
              p_calculated_at: calculation.calculatedAt,
              p_scoring_inputs: capture.scoringInputs,
              p_original_field: capture.originalField,
              p_calculator_predictions:
                calculation.calculatorPredictions,
              p_power_predictions:
                calculation.powerRatingPredictions,
              p_expected_audit_ids: null,
            },
          )
        : await supabase.rpc(
            "smartpunt_save_draft_predictions",
            {
              p_race_id: calculation.raceId,
              p_expected_fingerprint:
                calculation.scoring_fingerprint,
              p_expected_prediction_state:
                calculation.prediction_state_fingerprint,
              p_scheduled_start:
                calculation.scheduled_start_utc,
              p_scoring_version: calculation.scoringVersion,
              p_calculator_predictions:
                calculation.calculatorPredictions,
              p_power_predictions:
                calculation.powerRatingPredictions,
            },
          );
    if (saveError || !saved) {
      throw new Error(
        saveError?.message ??
          "Missing draft prediction save result",
      );
    }

    if (
      useScoringCapture &&
      (
        saved.scoring_inputs_captured !== true ||
        saved.capture_source !== "draft_preparation" ||
        !Number.isSafeInteger(saved.scoring_input_capture_id) ||
        saved.scoring_input_capture_id <= 0 ||
        saved.captured_prediction_fingerprint !==
          saved.prediction_state_fingerprint
      )
    ) {
      throw new Error("Scoring capture save requires reconciliation");
    }

    if (
      saved.status !== "PREPARED" ||
      Number(saved.race_id) !==
        calculation.raceId ||
      Number(saved.meeting_id) !==
        calculation.meetingId ||
      saved.race_status !== "draft" ||
      saved.scoring_version !== "v7.4" ||
      saved.scoring_fingerprint !==
        calculation.scoring_fingerprint ||
      saved.active_runners !==
        calculation.active_runner_count ||
      saved.calculator_predictions !==
        calculation.active_runner_count ||
      saved.power_predictions !==
        calculation.active_runner_count ||
      saved.track_condition !==
        calculation.track_condition ||
      saved.calculator_released !== false ||
      saved.publication_authorised !== false ||
      typeof saved.prediction_state_fingerprint !==
        "string" ||
      !/^[a-f0-9]{32}$/.test(
        saved.prediction_state_fingerprint,
      ) ||
      saved.prediction_state_fingerprint ===
        calculation.prediction_state_fingerprint
    ) {
      throw new Error(
        "Draft prediction save requires reconciliation",
      );
    }

    console.info(
      "[SmartPunt Draft Preparation]",
      {
        raceId: calculation.raceId,
        meetingId: calculation.meetingId,
        activeRunners:
          calculation.active_runner_count,
        calculatorPredictions:
          saved.calculator_predictions,
        powerPredictions:
          saved.power_predictions,
        elapsedMs: Date.now() - startedAt,
      },
    );

    return response({
      success: true,
      mode,
      status: "PREPARED",

      ...summary,

      previous_prediction_state_fingerprint:
        calculation.prediction_state_fingerprint,

      prediction_state_fingerprint:
        saved.prediction_state_fingerprint,

      prepared_at: saved.prepared_at,

      race_status: "draft",

      execution_attempted: true,
      execution_authorised: true,
      reconciliation_required: false,

      elapsedMs: Date.now() - startedAt,
    });

  } catch (error) {
    console.error(
      "[SmartPunt Draft Preparation Failed]",
      {
        raceId: body.raceId,
        mode,
        executionAttempted,
        error:
          error instanceof Error
            ? error.message
            : "Unknown draft preparation error",
      },
    );

    return response(
      {
        success: false,
        mode,
        status: "REVIEW_REQUIRED",
        race_id: body.raceId,

        error: executionAttempted
          ? "Draft save outcome requires reconciliation before retrying"
          : "Draft preparation failed",

        execution_attempted:
          executionAttempted,

        execution_authorised:
          executionAttempted,

        reconciliation_required:
          executionAttempted,

        publication_authorised: false,

        ...(!executionAttempted
          ? { database_writes: 0 }
          : {}),

        elapsedMs: Date.now() - startedAt,
      },
      executionAttempted ? 500 : 409,
    );
  }
}
