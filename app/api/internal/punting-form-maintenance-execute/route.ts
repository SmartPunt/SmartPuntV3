import { NextResponse } from "next/server";
import {
  createHash,
  timingSafeEqual,
} from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import {
  calculateMaintenancePredictions,
} from "@/lib/actions";

import {
  prepareAutomaticScratching,
} from "@/lib/punting-form-scratching-identity";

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
    Object.keys(body).length !== 2
  ) {
    return response(
      {
        success: false,
        error: "Invalid maintenance request",
      },
      400,
    );
  }

  const scratchingRequest =
    body.mode === "scratching_preview" ||
    body.mode === "scratching_execute";

  const refreshRequest =
    body.mode === "refresh_preview" ||
    body.mode === "refresh_execute";

  if (
    (!scratchingRequest && !refreshRequest) ||
    (
      scratchingRequest &&
      (
        !Number.isSafeInteger(body.runnerId) ||
        body.runnerId <= 0
      )
    ) ||
    (
      refreshRequest &&
      (
        !Number.isSafeInteger(body.raceId) ||
        body.raceId <= 0
      )
    )
  ) {
    return response(
      {
        success: false,
        error: "Invalid maintenance request",
      },
      400,
    );
  }
  const executeRefresh =
    body.mode === "refresh_execute";

  const responseMode = executeRefresh
    ? "REFRESH_EXECUTE"
    : "REFRESH_PREVIEW";

  if (
    executeRefresh &&
    process.env.SMARTPUNT_V1_MAINTENANCE_EXECUTION !==
      "enabled"
  ) {
    return response(
      {
        success: false,
        mode: responseMode,
        error: "Maintenance execution is disabled",
        database_writes: 0,
        calculator_recalculations: 0,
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

  if (scratchingRequest) {
    const executeScratching =
      body.mode === "scratching_execute";

    const scratchingMode = executeScratching
      ? "SCRATCHING_EXECUTE"
      : "SCRATCHING_PREVIEW";

    if (
      executeScratching &&
      process.env.SMARTPUNT_V1_MAINTENANCE_EXECUTION !==
        "enabled"
    ) {
      return response(
        {
          success: false,
          mode: scratchingMode,
          error: "Maintenance execution is disabled",
          database_writes: 0,
          calculator_recalculations: 0,
          execution_authorised: false,
        },
        503,
      );
    }

    let executionAttempted = false;

    try {
      const prepared =
        await prepareAutomaticScratching(
          supabase,
          body.runnerId,
        );

      const evidence = prepared.evidence;

      if (!executeScratching) {
        return response({
          success: true,
          mode: scratchingMode,
          status: "SCRATCHING_EVIDENCE_VERIFIED",
          runner_id: prepared.runnerId,
          race_id: prepared.raceId,
          already_scratched:
            prepared.alreadyScratched,
          refresh_expected:
            prepared.refreshExpected,
          pf_meeting_id: evidence.pfMeetingId,
          pf_race_id: evidence.pfRaceId,
          pf_runner_id: evidence.pfRunnerId,
          evidence_snapshot_id:
            evidence.evidenceSnapshotId,
          evidence_collected_at:
            evidence.evidenceCollectedAtUtc,
          scheduled_start:
            evidence.scheduledStartUtc,
          database_writes: 0,
          calculator_recalculations: 0,
          execution_authorised: false,
        });
      }

      // Keep permanent scratching execution blocked
      // until refresh recovery and legacy writer
      // protections have been installed.

      return response(
        {
          success: false,
          mode: scratchingMode,
          status: "EXECUTION_NOT_ACTIVATED",
          error:
            "Automatic scratching activation is pending",
          database_writes: 0,
          calculator_recalculations: 0,
          execution_authorised: false,
        },
        503,
      );

    } catch (error) {
      console.error(
        `[SmartPunt ${scratchingMode}]`,
        error instanceof Error
          ? error.message
          : "Unknown error",
      );

      return response(
        {
          success: false,
          mode: scratchingMode,
          error:
            "Scratching preparation failed",
          execution_attempted: executionAttempted,
          execution_authorised: false,
        },
        500,
      );
    }
  }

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
        mode: responseMode,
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

    if (executeRefresh) {
      if (Date.now() >= scheduledStart) {
        throw new Error(
          "Race started before automatic refresh",
        );
      }

      const {
        data: execution,
        error: executionError,
      } = await supabase.rpc(
        "smartpunt_execute_automatic_refresh",
        {
          p_race_id: body.raceId,

          p_expected_scoring_fingerprint:
            calculation.scoring_fingerprint,

          p_scheduled_race_start_at:
            calculation.scheduled_start_utc,

          p_scoring_version:
            calculation.scoringVersion,

          p_calculator_payload:
            calculation.calculatorPredictions,

          p_power_payload:
            calculation.powerRatingPredictions,

          p_expected_prediction_state_fingerprint:
            calculation.prediction_state_fingerprint,
        },
      );

      if (executionError || !execution) {
        throw new Error(
          executionError?.message ??
            "Missing automatic refresh result",
        );
      }

      if (
        execution.status !== "APPLIED" ||
        Number(execution.race_id) !== body.raceId ||
        execution.scoring_version !==
          calculation.scoringVersion ||
        execution.active_runners !==
          preparation.active_runners ||
        execution.calculator_predictions !==
          preparation.active_runners ||
        execution.power_rating_predictions !==
          preparation.active_runners ||
        execution.audit_records_completed !==
          preparation.pending_operations
      ) {
        throw new Error(
          "Automatic refresh result requires reconciliation",
        );
      }

      console.info(
        "[SmartPunt Automatic Maintenance Refresh]",
        {
          raceId: body.raceId,
          activeRunners:
            execution.active_runners,
          calculatorPredictions:
            execution.calculator_predictions,
          powerPredictions:
            execution.power_rating_predictions,
          auditRecordsCompleted:
            execution.audit_records_completed,
          refreshedAt:
            execution.refreshed_at,
        },
      );

      return response({
        success: true,
        mode: responseMode,
        status: "APPLIED",
        race_id: body.raceId,
        scoring_version:
          execution.scoring_version,
        active_runners:
          execution.active_runners,
        calculator_predictions:
          execution.calculator_predictions,
        power_predictions:
          execution.power_rating_predictions,
        audit_records_completed:
          execution.audit_records_completed,
        refreshed_at:
          execution.refreshed_at,
        calculator_recalculations: 1,
        execution_authorised: true,
      });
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
      `Maintenance ${responseMode} failed`,
      error instanceof Error
        ? error.message
        : "Unknown error",
    );

    return response(
      {
        success: false,
        mode: responseMode,
        error: executeRefresh
          ? "Automatic refresh failed; reconcile maintenance state before retrying"
          : "Maintenance execution preview failed",
        execution_authorised: executeRefresh,
      },
      500,
    );
  }
}
