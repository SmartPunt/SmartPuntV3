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

import {
  prepareAutomaticScratchingBatch,
} from "@/lib/punting-form-scratching-batch";

import {
  prepareAutomaticConditionChange,
} from "@/lib/punting-form-condition-identity";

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

function validRecoveryAuditIds(
  value: unknown,
): value is number[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (id: unknown) =>
        typeof id === "number" &&
        Number.isSafeInteger(id) &&
        id > 0,
    ) &&
    new Set(value).size === value.length
  );
}

function matchingRecoveryAuditIds(
  actual: unknown,
  expected: unknown,
): boolean {
  if (
    !validRecoveryAuditIds(actual) ||
    !validRecoveryAuditIds(expected) ||
    actual.length !== expected.length
  ) {
    return false;
  }

  const actualSorted = [...actual].sort(
    (a, b) => a - b,
  );

  const expectedSorted = [...expected].sort(
    (a, b) => a - b,
  );

  return actualSorted.every(
    (id, index) => id === expectedSorted[index],
  );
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
    Object.keys(body).length !==
      (
        body.mode === "recovery_preview"
          ? 1
          : body.mode === "recovery_execute"
            ? 7
            : body.mode === "condition_execute"
              ? 6
              : 2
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

  const scratchingRequest =
    body.mode === "scratching_preview" ||
    body.mode === "scratching_execute";

  const executeRecovery =
    body.mode === "recovery_execute";

  const refreshRequest =
    body.mode === "refresh_preview" ||
    body.mode === "refresh_execute" ||
    executeRecovery;

  const recoveryRequest =
    body.mode === "recovery_preview";

  const batchScratchingRequest =
    body.mode === "scratching_batch_preview";

  const executeCondition =
    body.mode === "condition_execute";

  const conditionPreviewRequest =
    body.mode === "condition_preview";

  const conditionRequest =
    conditionPreviewRequest ||
    executeCondition;

  if (
    (
      !scratchingRequest &&
      !refreshRequest &&
      !recoveryRequest &&
      !batchScratchingRequest &&
      !conditionRequest
    ) ||
    (
      conditionRequest &&
      (
        !Number.isSafeInteger(body.meetingId) ||
        body.meetingId <= 0
      )
    ) ||
    (
      executeCondition &&
      (
        typeof body.expectedPreparationFingerprint !==
          "string" ||
        !/^[a-f0-9]{64}$/.test(
          body.expectedPreparationFingerprint,
        ) ||
        typeof body.expectedEvidenceSnapshotId !==
          "string" ||
        !/^[1-9][0-9]*$/.test(
          body.expectedEvidenceSnapshotId,
        ) ||
        !["Good", "Soft", "Heavy", "Synthetic"].includes(
          body.expectedPreviousCondition,
        ) ||
        !["Good", "Soft", "Heavy", "Synthetic"].includes(
          body.expectedNewCondition,
        ) ||
        body.expectedPreviousCondition ===
          body.expectedNewCondition
      )
    ) ||
    (
      batchScratchingRequest &&
      (
        !Array.isArray(body.runnerIds) ||
        body.runnerIds.length < 1 ||
        body.runnerIds.length > 25 ||
        body.runnerIds.some(
          (id: unknown) =>
            typeof id !== "number" ||
            !Number.isSafeInteger(id) ||
            id <= 0
        ) ||
        new Set(body.runnerIds).size !==
          body.runnerIds.length
      )
    ) ||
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
    ) ||
    (
      executeRecovery &&
      (
        !validRecoveryAuditIds(
          body.expectedAuditIds,
        ) ||
        typeof body.expectedScheduledStart !==
          "string" ||
        !Number.isFinite(
          Date.parse(body.expectedScheduledStart),
        ) ||
        Date.parse(body.expectedScheduledStart) <=
          Date.now() ||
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
        !Number.isSafeInteger(
          body.expectedActiveRunners,
        ) ||
        body.expectedActiveRunners < 2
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
    body.mode === "refresh_execute" ||
    executeRecovery;

  const responseMode = executeRecovery
    ? "RECOVERY_EXECUTE"
    : executeRefresh
      ? "REFRESH_EXECUTE"
      : "REFRESH_PREVIEW";

  if (
    executeRecovery &&
    process.env.SMARTPUNT_V1_RECOVERY_EXECUTION !==
      "enabled"
  ) {
    return response(
      {
        success: false,
        mode: responseMode,
        status: "EXECUTION_NOT_ACTIVATED",
        error: "Automatic recovery execution is disabled",
        database_writes: 0,
        calculator_recalculations: 0,
        execution_authorised: false,
      },
      503,
    );
  }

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

  if (conditionRequest) {
    const startedAt = Date.now();

    const conditionMode = executeCondition
      ? "CONDITION_EXECUTE"
      : "CONDITION_PREVIEW";

    let executionAttempted = false;

    if (
      executeCondition &&
      (
        process.env.SMARTPUNT_V1_MAINTENANCE_EXECUTION !==
          "enabled" ||
        process.env.SMARTPUNT_V1_CONDITION_EXECUTION !==
          "enabled"
      )
    ) {
      return response(
        {
          success: false,
          mode: conditionMode,
          status: "EXECUTION_NOT_ACTIVATED",
          error: "Automatic condition execution is disabled",
          database_writes: 0,
          calculator_recalculations: 0,
          execution_authorised: false,
        },
        503,
      );
    }

    try {
      const preparation =
        await prepareAutomaticConditionChange(
          supabase,
          body.meetingId,
        );

      if (
        preparation.meetingId !== body.meetingId ||
        preparation.database_writes !== 0 ||
        preparation.calculator_recalculations !== 0 ||
        preparation.execution_authorised !== false ||
        ![
          "CONDITION_CHANGE_CANDIDATE",
          "NO_CHANGE_REQUIRED",
          "NO_REMAINING_ELIGIBLE_RACES",
        ].includes(preparation.status)
      ) {
        throw new Error(
          "Invalid condition preparation result",
        );
      }

      if (
        preparation.raceSchedules.length !==
          preparation.raceCount ||
        preparation.upcomingRaceIds.length +
          preparation.protectedRaceIds.length !==
          preparation.raceCount
      ) {
        throw new Error(
          "Condition preparation race coverage mismatch",
        );
      }

       // Bind execution to the complete approved preparation.

      const preparationFingerprint = createHash("sha256")
        .update(
          JSON.stringify({
            version: 1,

            status: preparation.status,

            meetingId: preparation.meetingId,

            meetingDate: preparation.meetingDate,

            pfMeetingId: String(
              preparation.pfMeetingId,
            ),

            expectedCondition:
              preparation.expectedCondition,

            newCondition:
              preparation.newCondition,

            evidenceSnapshotId: String(
              preparation.evidence.evidenceSnapshotId,
            ),

            evidenceCollectedAtUtc:
              preparation.evidence.evidenceCollectedAtUtc,

            raceCount: preparation.raceCount,

            raceSchedules: preparation.raceSchedules
              .map((schedule) => ({
                race_id: Number(schedule.race_id),

                pf_race_id: String(
                  schedule.pf_race_id,
                ),

                scheduled_start:
                  schedule.scheduled_start,
              }))
              .sort(
                (a, b) => a.race_id - b.race_id,
              ),

            upcomingRaceIds: [
              ...preparation.upcomingRaceIds,
            ].sort((a, b) => a - b),

            protectedRaceIds: [
              ...preparation.protectedRaceIds,
            ].sort((a, b) => a - b),

            expectedRefreshRaceIds: [
              ...preparation.expectedRefreshRaceIds,
            ].sort((a, b) => a - b),
          }),
        )
        .digest("hex");

      if (
        executeCondition &&
        (
          preparation.status !==
            "CONDITION_CHANGE_CANDIDATE" ||

          String(
            preparation.evidence.evidenceSnapshotId,
          ) !== body.expectedEvidenceSnapshotId ||

          preparation.expectedCondition !==
            body.expectedPreviousCondition ||

          preparation.newCondition !==
            body.expectedNewCondition ||

          preparationFingerprint !==
            body.expectedPreparationFingerprint
        )
      ) {
        return response(
          {
            success: false,
            mode: conditionMode,
            status: "CONDITION_EVIDENCE_CHANGED",
            meetingId: body.meetingId,
            error:
              "Condition preparation changed after preview",
            execution_attempted: false,
            reconciliation_required: false,
            database_writes: 0,
            calculator_recalculations: 0,
            execution_authorised: false,
          },
          409,
        );
      }

      if (
        executeCondition &&
        preparation.status ===
          "CONDITION_CHANGE_CANDIDATE"
      ) {
        const evidence = preparation.evidence;

        const evidenceCollectedAt = Date.parse(
          evidence.evidenceCollectedAtUtc,
        );

        const now = Date.now();

        if (
          !Number.isFinite(evidenceCollectedAt) ||
          evidenceCollectedAt > now ||
          now - evidenceCollectedAt >
            60 * 60 * 1000 ||
          preparation.expectedCondition ===
            preparation.newCondition ||
          preparation.upcomingRaceIds.length === 0
        ) {
          throw new Error(
            "Condition execution evidence is no longer eligible",
          );
        }

        executionAttempted = true;

        const {
          data: execution,
          error: executionError,
        } = await supabase.rpc(
          "smartpunt_execute_guarded_condition_change",
          {
            p_smartpunt_meeting_id:
              preparation.meetingId,

            p_pf_meeting_id:
              preparation.pfMeetingId,

            p_expected_condition:
              preparation.expectedCondition,

            p_new_condition:
              preparation.newCondition,

            p_evidence_snapshot_id:
              evidence.evidenceSnapshotId,

            p_evidence_collected_at:
              evidence.evidenceCollectedAtUtc,

            p_provider_evidence:
              evidence.providerEvidence,

            p_race_schedules:
              preparation.raceSchedules,

            p_expected_updated_race_ids:
              preparation.upcomingRaceIds,

            p_expected_protected_race_ids:
              preparation.protectedRaceIds,

            p_expected_refresh_race_ids:
              preparation.expectedRefreshRaceIds,
          },
        );

        if (executionError || !execution) {
          throw new Error(
            executionError?.message ??
              "Missing condition execution result",
          );
        }

        if (execution.approval_verified !== true) {
          throw new Error(
            "Condition database approval was not verified",
          );
        }
        if (
          [
            "ALREADY_APPLIED",
            "NO_CHANGE_REQUIRED",
            "NO_REMAINING_ELIGIBLE_RACES",
          ].includes(execution.status)
        ) {
          if (
            execution.database_writes !== 0
          ) {
            throw new Error(
              "Unexpected condition no-change result",
            );
          }

          return response({
            success: true,
            mode: conditionMode,
            status: execution.status,
            meetingId: preparation.meetingId,
            refresh_reconciliation_required: true,
            database_writes: 0,
            calculator_recalculations: 0,
            execution_authorised: true,
          });
        }

        if (
          execution.status !== "APPLIED" ||
          Number(execution.meeting_id) !==
            preparation.meetingId ||
          String(execution.pf_meeting_id) !==
            String(preparation.pfMeetingId) ||
          String(execution.evidence_snapshot_id) !==
            String(evidence.evidenceSnapshotId) ||
          execution.previous_condition !==
            preparation.expectedCondition ||
          execution.new_condition !==
            preparation.newCondition ||
          execution.calculator_recalculations !== 0 ||
          !Number.isSafeInteger(
            execution.updated_count,
          ) ||
          execution.updated_count < 1 ||
          !Number.isSafeInteger(
            execution.protected_count,
          ) ||
          execution.protected_count < 0 ||
          execution.updated_count +
            execution.protected_count !==
            preparation.raceCount ||
          execution.audit_records !==
            execution.updated_count ||
          !Array.isArray(execution.updated_races) ||
          execution.updated_races.length !==
            execution.updated_count ||
          !Array.isArray(execution.refresh_races) ||
          !Number.isSafeInteger(
            execution.refresh_count,
          ) ||
          execution.refresh_count < 0 ||
          execution.refresh_races.length !==
            execution.refresh_count
        ) {
          throw new Error(
            "Condition execution result requires reconciliation",
          );
        }

        const eligibleRaceIds = new Set<number>(
          preparation.upcomingRaceIds,
        );

        const expectedRefreshRaceIds =
          new Set<number>(
            preparation.expectedRefreshRaceIds,
          );

        const schedules = new Map(
          preparation.raceSchedules.map(
            (schedule) => [
              Number(schedule.race_id),
              Date.parse(schedule.scheduled_start),
            ] as const,
          ),
        );

        const updatedRaceIds = new Set<number>();
        const auditIds = new Set<number>();

        const pendingRefreshes =
          new Map<number, number>();

        for (const race of execution.updated_races) {
          const raceId = Number(race.race_id);
          const auditId = Number(race.audit_id);

          if (
            !eligibleRaceIds.has(raceId) ||
            updatedRaceIds.has(raceId) ||
            !Number.isSafeInteger(auditId) ||
            auditId <= 0 ||
            auditIds.has(auditId) ||
            Date.parse(race.scheduled_start) !==
              schedules.get(raceId) ||
            !["pending", "not_required"].includes(
              race.refresh_status,
            ) ||
            (
              race.refresh_status === "pending"
            ) !== expectedRefreshRaceIds.has(raceId)
          ) {
            throw new Error(
              "Condition execution race identity mismatch",
            );
          }

          updatedRaceIds.add(raceId);
          auditIds.add(auditId);

          if (race.refresh_status === "pending") {
            pendingRefreshes.set(raceId, auditId);
          }
        }

        if (
          pendingRefreshes.size !==
            execution.refresh_count
        ) {
          throw new Error(
            "Condition refresh obligation count mismatch",
          );
        }

        const verifiedRefreshRaceIds =
          new Set<number>();

        for (const race of execution.refresh_races) {
          const raceId = Number(race.race_id);
          const auditId = Number(race.audit_id);

          if (
            !pendingRefreshes.has(raceId) ||
            pendingRefreshes.get(raceId) !==
              auditId ||
            verifiedRefreshRaceIds.has(raceId) ||
            Date.parse(race.scheduled_start) !==
              schedules.get(raceId)
          ) {
            throw new Error(
              "Condition refresh obligation identity mismatch",
            );
          }

          verifiedRefreshRaceIds.add(raceId);
        }

        console.info(
          "[SmartPunt Automatic Condition Change]",
          {
            meetingId: preparation.meetingId,
            previousCondition:
              preparation.expectedCondition,
            newCondition:
              preparation.newCondition,
            evidenceSnapshotId:
              evidence.evidenceSnapshotId,
            updatedRaces:
              execution.updated_count,
            protectedRaces:
              execution.protected_count,
            refreshRaces:
              execution.refresh_count,
            elapsedMs:
              Date.now() - startedAt,
          },
        );

        return response({
          success: true,
          mode: conditionMode,
          status: "APPLIED",

          meetingId: preparation.meetingId,
          pfMeetingId: preparation.pfMeetingId,

          previousCondition:
            preparation.expectedCondition,

          newCondition:
            preparation.newCondition,

          evidenceSnapshotId:
            evidence.evidenceSnapshotId,

          updated_count:
            execution.updated_count,

          updated_races:
            execution.updated_races,

          protected_count:
            execution.protected_count,

          protected_races:
            execution.protected_races,

          audit_records:
            execution.audit_records,

          refresh_count:
            execution.refresh_count,

          refresh_races:
            execution.refresh_races,

          refresh_reconciliation_required:
            execution.refresh_count > 0,

          elapsedMs:
            Date.now() - startedAt,

          calculator_recalculations: 0,
          execution_authorised: true,
        });
      }

      return response({
        success: true,
        mode: conditionMode,
        status: preparation.status,

        meetingId: preparation.meetingId,
        meetingDate: preparation.meetingDate,
        pfMeetingId: preparation.pfMeetingId,

        expectedCondition:
          preparation.expectedCondition,

        newCondition:
          preparation.newCondition,

        raceCount:
          preparation.raceCount,

        raceSchedules:
          preparation.raceSchedules,

        upcomingRaceIds:
          preparation.upcomingRaceIds,

        protectedRaceIds:
          preparation.protectedRaceIds,

        expectedRefreshRaceIds:
          preparation.expectedRefreshRaceIds,

        evidenceSnapshotId:
          preparation.evidence.evidenceSnapshotId,

        evidenceCollectedAtUtc:
          preparation.evidence.evidenceCollectedAtUtc,

        evidenceSavedAtUtc:
          preparation.evidence.evidenceSavedAtUtc,

        preparationFingerprint,

        elapsedMs:
          Date.now() - startedAt,

        database_writes: 0,
        calculator_recalculations: 0,
        execution_authorised: false,
      });

     } catch (error) {
      console.error(
        `[SmartPunt ${conditionMode}]`,
        error instanceof Error
          ? error.message
          : "Unknown condition maintenance error",
      );

      return response(
        {
          success: false,
          mode: conditionMode,
          status: "REVIEW_REQUIRED",
          meetingId: body.meetingId,

          error: executionAttempted
            ? "Condition execution outcome requires reconciliation before retrying"
            : "Condition preparation failed",

          execution_attempted:
            executionAttempted,

          reconciliation_required:
            executionAttempted,

          ...(!executionAttempted
            ? {
                database_writes: 0,
                calculator_recalculations: 0,
              }
            : {}),

          execution_authorised:
            executionAttempted,
        },
        executionAttempted ? 500 : 409,
      );
    }
  }

  if (batchScratchingRequest) {
    const startedAt = Date.now();

    try {
      const batch =
        await prepareAutomaticScratchingBatch(
          supabase,
          body.runnerIds,
        );

      if (
        batch.requestedCount !==
          body.runnerIds.length ||
        batch.successfulCount !==
          batch.previews.length ||
        batch.failedCount !==
          batch.failures.length ||
        batch.successfulCount +
          batch.failedCount !==
          batch.requestedCount ||
        batch.databaseWrites !== 0 ||
        batch.calculatorRecalculations !== 0 ||
        batch.executionAuthorised !== false
      ) {
        throw new Error(
          "Invalid batch preview result",
        );
      }

      const requestedIds =
        new Set<number>(body.runnerIds);

      const returnedIds = new Set<number>();

      for (const item of [
        ...batch.previews,
        ...batch.failures,
      ]) {
        if (
          !requestedIds.has(item.runnerId) ||
          returnedIds.has(item.runnerId)
        ) {
          throw new Error(
            "Batch runner identity mismatch",
          );
        }

        returnedIds.add(item.runnerId);
      }

      if (
        returnedIds.size !== requestedIds.size
      ) {
        throw new Error(
          "Incomplete batch runner coverage",
        );
      }

      const durationMs =
        Date.now() - startedAt;

      console.info(
        "[SmartPunt Batch Scratching Preview]",
        {
          requested: batch.requestedCount,
          successful: batch.successfulCount,
          failed: batch.failedCount,
          durationMs,
        },
      );

      return response({
        success: true,
        mode: "SCRATCHING_BATCH_PREVIEW",

        status:
          batch.failedCount === 0
            ? "PREVIEW_COMPLETE"
            : "REVIEW_REQUIRED",

        requested_count:
          batch.requestedCount,

        successful_count:
          batch.successfulCount,

        failed_count:
          batch.failedCount,

        previews: batch.previews,
        failures: batch.failures,

        duration_ms: durationMs,

        database_writes: 0,
        calculator_recalculations: 0,
        execution_authorised: false,
      });

    } catch (error) {
      console.error(
        "[SmartPunt Batch Scratching Preview Failed]",
        {
          durationMs:
            Date.now() - startedAt,

          error:
            error instanceof Error
              ? error.message
              : "Unknown batch preview error",
        },
      );

      return response(
        {
          success: false,
          mode: "SCRATCHING_BATCH_PREVIEW",
          error: "Batch scratching preview failed",
          database_writes: 0,
          calculator_recalculations: 0,
          execution_authorised: false,
        },
        500,
      );
    }
  }

  if (recoveryRequest) {
    try {
      const {
        data: recovery,
        error: recoveryError,
      } = await supabase.rpc(
        "smartpunt_list_pending_maintenance",
      );

      if (recoveryError || !recovery) {
        throw new Error(
          recoveryError?.message ??
            "Missing maintenance recovery result",
        );
      }

      if (
        recovery.status !== "CHECKED" ||
        !Number.isSafeInteger(recovery.race_count) ||
        recovery.race_count < 0 ||
        !Array.isArray(recovery.races) ||
        recovery.races.length !== recovery.race_count ||
        recovery.database_writes !== 0 ||
        recovery.calculator_recalculations !== 0 ||
        recovery.execution_authorised !== false
      ) {
        throw new Error(
          "Invalid maintenance recovery result",
        );
      }

      const seenRaceIds = new Set<number>();
      const seenAuditIds = new Set<number>();

      for (const race of recovery.races) {
        if (
          !race ||
          !Number.isSafeInteger(race.race_id) ||
          race.race_id <= 0 ||
          seenRaceIds.has(race.race_id) ||
          !Number.isSafeInteger(race.meeting_id) ||
          race.meeting_id <= 0 ||
          typeof race.meeting_date !== "string" ||
          !/^\d{4}-\d{2}-\d{2}$/.test(
            race.meeting_date,
          ) ||
          typeof race.scheduled_start !== "string" ||
          !Number.isFinite(
            Date.parse(race.scheduled_start),
          ) ||
          !Number.isSafeInteger(
            race.outstanding_operations,
          ) ||
          race.outstanding_operations < 1 ||
          !Array.isArray(race.audit_ids) ||
          race.audit_ids.length !==
            race.outstanding_operations ||
          (
            race.recovery_status !==
              "RECOVERY_CANDIDATE" &&
            race.recovery_status !==
              "REVIEW_REQUIRED"
          )
        ) {
          throw new Error(
            "Invalid outstanding maintenance race",
          );
        }

        seenRaceIds.add(race.race_id);

        for (const auditId of race.audit_ids) {
          if (
            !Number.isSafeInteger(auditId) ||
            auditId <= 0 ||
            seenAuditIds.has(auditId)
          ) {
            throw new Error(
              "Invalid maintenance audit identity",
            );
          }

          seenAuditIds.add(auditId);
        }
      }

      const recoveryCandidates =
        recovery.races.filter(
          (race: { recovery_status: string }) =>
            race.recovery_status ===
            "RECOVERY_CANDIDATE",
        );

      const reviewRequired =
        recovery.races.filter(
          (race: { recovery_status: string }) =>
            race.recovery_status ===
            "REVIEW_REQUIRED",
        );

      return response({
        success: true,
        mode: "RECOVERY_PREVIEW",
        status: "CHECKED",
        retrieved_at: recovery.retrieved_at,
        race_count: recovery.race_count,
        recovery_candidate_count:
          recoveryCandidates.length,
        review_required_count:
          reviewRequired.length,
        recovery_candidates: recoveryCandidates,
        review_required: reviewRequired,
        database_writes: 0,
        calculator_recalculations: 0,
        execution_authorised: false,
      });
    } catch (error) {
      console.error(
        "[SmartPunt Maintenance Recovery]",
        error instanceof Error
          ? error.message
          : "Unknown error",
      );

      return response(
        {
          success: false,
          mode: "RECOVERY_PREVIEW",
          error: "Maintenance recovery discovery failed",
          database_writes: 0,
          calculator_recalculations: 0,
          execution_authorised: false,
        },
        500,
      );
    }
  }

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

      if (
        process.env.SMARTPUNT_V1_SCRATCHING_EXECUTION !==
        "enabled"
      ) {
        return response(
          {
            success: false,
            mode: scratchingMode,
            status: "EXECUTION_NOT_ACTIVATED",
            error: "Automatic scratching execution is disabled",
            database_writes: 0,
            calculator_recalculations: 0,
            execution_authorised: false,
          },
          503,
        );
      }

      const scheduledStart = Date.parse(
        evidence.scheduledStartUtc,
      );

      const evidenceCollectedAt = Date.parse(
        evidence.evidenceCollectedAtUtc,
      );

      const now = Date.now();

      if (
        !Number.isFinite(scheduledStart) ||
        !Number.isFinite(evidenceCollectedAt) ||
        now >= scheduledStart ||
        evidenceCollectedAt > now ||
        now - evidenceCollectedAt > 60 * 60 * 1000
      ) {
        throw new Error(
          "Scratching evidence eligibility expired",
        );
      }

      executionAttempted = true;

      const {
        data: execution,
        error: executionError,
      } = await supabase.rpc(
        "smartpunt_execute_maintenance_scratching",
        {
          p_smartpunt_runner_id:
            prepared.runnerId,

          p_pf_meeting_id:
            evidence.pfMeetingId,

          p_pf_race_id:
            evidence.pfRaceId,

          p_pf_runner_id:
            evidence.pfRunnerId,

          p_evidence_snapshot_id:
            evidence.evidenceSnapshotId,

          p_evidence_collected_at:
            evidence.evidenceCollectedAtUtc,

          p_scheduled_race_start_at:
            evidence.scheduledStartUtc,

          p_provider_evidence:
            evidence.providerEvidence,
        },
      );

      if (executionError || !execution) {
        throw new Error(
          executionError?.message ??
            "Missing scratching execution result",
        );
      }

      if (
        execution.status === "ALREADY_APPLIED" ||
        execution.status === "ALREADY_SCRATCHED"
      ) {
        if (
          execution.database_writes !== 0 ||
          (
            execution.status === "ALREADY_APPLIED" &&
            execution.operation_key !==
              `scratching:${evidence.pfMeetingId}:${evidence.pfRaceId}:${evidence.pfRunnerId}`
          ) ||
          (
            execution.status === "ALREADY_SCRATCHED" &&
            Number(execution.smartpunt_runner_id) !==
              prepared.runnerId
          )
        ) {
          throw new Error(
            "Unexpected existing scratching result",
          );
        }

        return response({
          success: true,
          mode: scratchingMode,
          status: execution.status,
          runner_id: prepared.runnerId,
          race_id: prepared.raceId,
          refresh_reconciliation_required: true,
          database_writes: 0,
          calculator_recalculations: 0,
          execution_authorised: true,
        });
      }

      if (
        execution.status !== "APPLIED" ||
        Number(execution.smartpunt_runner_id) !==
          prepared.runnerId ||
        Number(execution.smartpunt_race_id) !==
          prepared.raceId ||
        !Number.isSafeInteger(
          Number(execution.audit_id),
        ) ||
        Number(execution.audit_id) <= 0 ||
        execution.operation_key !==
          `scratching:${evidence.pfMeetingId}:${evidence.pfRaceId}:${evidence.pfRunnerId}` ||
        execution.applied_state?.scratched !== true ||
        !Number.isSafeInteger(
          execution.applied_state?.active_runners,
        ) ||
        execution.applied_state.active_runners < 2 ||
        !["win_only", "top_2", "top_3"].includes(
          execution.applied_state?.place_terms,
        ) ||
        !["pending", "not_required"].includes(
          execution.refresh_status,
        ) ||
        execution.calculator_recalculations !== 0
      ) {
        throw new Error(
          "Scratching execution result requires reconciliation",
        );
      }

      console.info(
        "[SmartPunt Automatic Scratching]",
        {
          runnerId: prepared.runnerId,
          raceId: prepared.raceId,
          auditId: execution.audit_id,
          evidenceSnapshotId:
            evidence.evidenceSnapshotId,
          refreshStatus:
            execution.refresh_status,
          activeRunners:
            execution.applied_state.active_runners,
          placeTerms:
            execution.applied_state.place_terms,
        },
      );

      return response({
        success: true,
        mode: scratchingMode,
        status: "APPLIED",
        runner_id: prepared.runnerId,
        race_id: prepared.raceId,
        audit_id: execution.audit_id,
        operation_key: execution.operation_key,
        previous_state: execution.previous_state,
        applied_state: execution.applied_state,
        refresh_status: execution.refresh_status,
        refresh_reconciliation_required:
          execution.refresh_status === "pending",
        calculator_recalculations: 0,
        execution_authorised: true,
      });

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
          error: executionAttempted
            ? "Scratching execution outcome requires reconciliation before retrying"
            : "Scratching preparation failed",

          execution_attempted:
            executionAttempted,

          reconciliation_required:
            executionAttempted,

          execution_authorised:
            executionAttempted,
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
      if (executeRecovery) {
        throw new Error(
          "Authorised recovery operation no longer exists",
        );
      }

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

    if (
      !validRecoveryAuditIds(
        preparation.audit_ids,
      ) ||
      preparation.audit_ids.length !==
        preparation.pending_operations
    ) {
      throw new Error(
        "Invalid preparation audit identities",
      );
    }

    const scheduledStart = Date.parse(
      preparation.scheduled_start,
    );

    if (
      executeRecovery &&
      (
        !matchingRecoveryAuditIds(
          preparation.audit_ids,
          body.expectedAuditIds,
        ) ||
        preparation.active_runners !==
          body.expectedActiveRunners ||
        scheduledStart !==
          Date.parse(body.expectedScheduledStart)
      )
    ) {
      throw new Error(
        "Authorised recovery state has changed",
      );
    }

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

    if (
      executeRecovery &&
      (
        calculation.scoring_fingerprint !==
          body.expectedScoringFingerprint ||
        calculation.prediction_state_fingerprint !==
          body.expectedPredictionStateFingerprint ||
        calculation.active_runner_count !==
          body.expectedActiveRunners ||
        Date.parse(
          calculation.scheduled_start_utc,
        ) !==
          Date.parse(
            body.expectedScheduledStart,
          )
      )
    ) {
      throw new Error(
        "Authorised recovery calculation has changed",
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

      const refreshArguments = {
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
      };

      const {
        data: execution,
        error: executionError,
      } = executeRecovery
        ? await supabase.rpc(
            "smartpunt_execute_automatic_recovery",
            {
              ...refreshArguments,

              p_expected_audit_ids:
                body.expectedAuditIds,
            },
          )
        : await supabase.rpc(
            "smartpunt_execute_automatic_refresh",
            refreshArguments,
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
          preparation.pending_operations ||
        (
          executeRecovery &&
          (
            execution.recovery_verified !== true ||
            execution.recovery_audit_count !==
              body.expectedAuditIds.length ||
            !matchingRecoveryAuditIds(
              execution.completed_audit_ids,
              body.expectedAuditIds,
            )
          )
        )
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

        ...(executeRecovery
          ? {
              recovery_verified:
                execution.recovery_verified,

              completed_audit_ids:
                execution.completed_audit_ids,

              recovery_audit_count:
                execution.recovery_audit_count,
            }
          : {}),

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
