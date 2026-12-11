import { NextResponse } from "next/server";
import {
  createHash,
  timingSafeEqual,
} from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import {
  calculateMaintenancePredictions,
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

  const supplied =
    request.headers.get("authorization") ?? "";

  const suppliedHash = createHash("sha256")
    .update(supplied)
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
    Object.keys(body).length !== 2 ||
    body.mode !== "refresh_preview" ||
    !Number.isSafeInteger(body.raceId) ||
    body.raceId <= 0
  ) {
    return response(
      {
        success: false,
        error: "Invalid maintenance preview request",
      },
      400,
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

  try {
    const {
      data: preparation,
      error: preparationError,
    } = await supabase.rpc(
      "smartpunt_prepare_maintenance_refresh",
      {
        p_race_id: body.raceId,
      },
    );

    if (preparationError || !preparation) {
      throw new Error(
        preparationError?.message ??
          "Missing refresh preparation",
      );
    }

    if (preparation.race_id !== body.raceId) {
      throw new Error(
        "Refresh preparation race mismatch",
      );
    }

    if (
      preparation.status ===
      "NO_REFRESH_REQUIRED"
    ) {
      return response({
        success: true,
        mode: "REFRESH_PREVIEW",
        status: "NO_REFRESH_REQUIRED",
        race_id: body.raceId,
        pending_operations: 0,
        database_writes: 0,
        calculator_recalculations: 0,
        execution_authorised: false,
      });
    }

    if (
      preparation.status !== "REFRESH_REQUIRED" ||
      typeof preparation.fingerprint !== "string" ||
      !/^[a-f0-9]{32}$/.test(
        preparation.fingerprint,
      ) ||
      !Number.isSafeInteger(
        preparation.active_runners,
      ) ||
      preparation.active_runners < 2 ||
      !Number.isSafeInteger(
        preparation.pending_operations,
      ) ||
      preparation.pending_operations < 1 ||
      typeof preparation.scheduled_start !==
        "string"
    ) {
      throw new Error(
        "Invalid refresh preparation",
      );
    }

    const scheduledStart = Date.parse(
      preparation.scheduled_start,
    );

    if (
      !Number.isFinite(scheduledStart) ||
      Date.now() >= scheduledStart
    ) {
      throw new Error(
        "Race started or invalid scheduled start",
      );
    }

    if (
      process.env.SMARTPUNT_V1_CALCULATION_TEST !==
      "enabled"
    ) {
      return response(
        {
          success: false,
          error: "Calculation testing is disabled",
        },
        503,
      );
    }

    const calculation =
      await calculateMaintenancePredictions(
        body.raceId,
        secret,
      );

    if (
      calculation.success !== true ||
      calculation.mode !== "CALCULATION_ONLY" ||
      calculation.execution_authorised !== false ||
      calculation.database_writes !== 0 ||
      calculation.calculator_recalculations !== 1 ||
      calculation.raceId !== body.raceId ||
      calculation.scoringVersion !== "v7.4" ||
      typeof calculation.scoring_fingerprint !== "string" ||
      !/^[a-f0-9]{32}$/.test(
        calculation.scoring_fingerprint,
      ) ||
      typeof calculation.prediction_state_fingerprint !== "string" ||
      !/^[a-f0-9]{32}$/.test(
        calculation.prediction_state_fingerprint,
      ) ||
      typeof calculation.scheduled_start_utc !== "string" ||
      Date.parse(calculation.scheduled_start_utc) !==
        scheduledStart ||
      calculation.calculator_coverage_matches !==
        true ||
      calculation.power_coverage_matches !== true ||
      calculation.active_runner_count !==
        preparation.active_runners ||
      !Array.isArray(
        calculation.calculatorPredictions,
      ) ||
      !Array.isArray(
        calculation.powerRatingPredictions,
      ) ||
      calculation.calculatorPredictions.length !==
        preparation.active_runners ||
      calculation.powerRatingPredictions.length !==
        preparation.active_runners
    ) {
      throw new Error(
        "Calculator payload validation failed",
      );
    }

    const {
      data: finalPreparation,
      error: finalPreparationError,
    } = await supabase.rpc(
      "smartpunt_prepare_maintenance_refresh",
      {
        p_race_id: body.raceId,
      },
    );

    if (
      finalPreparationError ||
      !finalPreparation ||
      finalPreparation.status !==
        "REFRESH_REQUIRED" ||
      finalPreparation.race_id !== body.raceId ||
      finalPreparation.fingerprint !==
        preparation.fingerprint ||
      finalPreparation.scheduled_start !==
        preparation.scheduled_start ||
      finalPreparation.active_runners !==
        preparation.active_runners ||
      finalPreparation.pending_operations !==
        preparation.pending_operations ||
      JSON.stringify(finalPreparation.audit_ids) !==
        JSON.stringify(preparation.audit_ids) ||
      Date.now() >= scheduledStart
    ) {
      throw new Error(
        "Maintenance state changed during calculation",
      );
    }

    const {
      data: finalPredictionState,
      error: finalPredictionStateError,
    } = await supabase.rpc(
      "smartpunt_read_prediction_state",
      {
        p_race_id: body.raceId,
      },
    );

    if (
      finalPredictionStateError ||
      !finalPredictionState ||
      finalPredictionState.status !== "READY" ||
      Number(finalPredictionState.race_id) !== body.raceId ||
      finalPredictionState.race_status !== "published" ||
      finalPredictionState.calculator_released !== true ||
      finalPredictionState.database_writes !== 0 ||
      finalPredictionState.calculator_recalculations !== 0 ||
      finalPredictionState.execution_authorised !== false ||
      finalPredictionState.scoring_fingerprint !==
        calculation.scoring_fingerprint ||
      finalPredictionState.prediction_state_fingerprint !==
        calculation.prediction_state_fingerprint ||
      Date.now() >= scheduledStart
    ) {
      throw new Error(
        "Prediction state changed before maintenance refresh",
      );
    }

    return response({
      success: true,
      mode: "REFRESH_PREVIEW",
      status: "REFRESH_PREVIEW_READY",
      race_id: body.raceId,
      pending_operations:
        preparation.pending_operations,
      audit_ids: preparation.audit_ids,
      scheduled_start: preparation.scheduled_start,
      fingerprint: preparation.fingerprint,
      scoring_fingerprint:
        calculation.scoring_fingerprint,
      prediction_state_fingerprint:
        calculation.prediction_state_fingerprint,
      verified_scheduled_start:
        calculation.scheduled_start_utc,
      scoring_version: calculation.scoringVersion,
      active_runners: preparation.active_runners,
      calculator_predictions:
        calculation.calculatorPredictions.length,
      power_predictions:
        calculation.powerRatingPredictions.length,
      missing_power_ratings:
        calculation.missing_power_ratings,
      database_writes: 0,
      calculator_recalculations: 1,
      execution_authorised: false,
    });
  } catch (error) {
    console.error(
      "Maintenance execution preview failed",
      error instanceof Error
        ? error.message
        : "Unknown error",
    );

    return response(
      {
        success: false,
        error: "Maintenance execution preview failed",
        execution_authorised: false,
      },
      500,
    );
  }
}
