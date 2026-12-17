import { NextResponse } from "next/server";

import {
  createHash,
  timingSafeEqual,
} from "node:crypto";

import { createClient } from "@supabase/supabase-js";

import {
  resolvePuntingFormMeetingSchedule,
} from "@/lib/punting-form-meeting-schedule";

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

function validFingerprint(
  value: unknown,
  length: 32 | 64,
): boolean {
  return (
    typeof value === "string" &&
    value.length === length &&
    /^[a-f0-9]+$/.test(value)
  );
}

function authorised(request: Request): boolean {
  const secret =
    process.env.SMARTPUNT_V1_AUTOMATION_SECRET;

  if (!secret || secret.length < 32) {
    return false;
  }

  const suppliedHash = createHash("sha256")
    .update(
      request.headers.get("authorization") ?? "",
    )
    .digest();

  const expectedHash = createHash("sha256")
    .update(`Bearer ${secret}`)
    .digest();

  return timingSafeEqual(
    suppliedHash,
    expectedHash,
  );
}

function exactRaceIds(
  actual: unknown,
  expected: number[],
): boolean {
  return (
    Array.isArray(actual) &&
    actual.length === expected.length &&
    actual.every(
      (id, index) =>
        Number.isSafeInteger(id) &&
        id === expected[index],
    )
  );
}

export async function POST(request: Request) {
  const startedAt = Date.now();

  if (!authorised(request)) {
    return response(
      {
        success: false,
        error: "Unauthorised",
      },
      401,
    );
  }

  let body;

  try {
    body = await request.json();
  } catch {
    return response(
      {
        success: false,
        error: "Invalid JSON",
      },
      400,
    );
  }

  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    ![
      "publication_preview",
      "publication_execute",
    ].includes(body.mode) ||
    !Number.isSafeInteger(body.meetingId) ||
    body.meetingId <= 0
  ) {
    return response(
      {
        success: false,
        error: "Invalid publication request",
      },
      400,
    );
  }

  const execute =
    body.mode === "publication_execute";

  const mode = execute
    ? "PUBLICATION_EXECUTE"
    : "PUBLICATION_PREVIEW";

  const allowedKeys = execute
    ? [
        "mode",
        "meetingId",
        "expectedMeetingFingerprint",
        "expectedScheduleFingerprint",
      ]
    : [
        "mode",
        "meetingId",
      ];

  if (
    Object.keys(body).length !==
      allowedKeys.length ||
    Object.keys(body).some(
      (key) => !allowedKeys.includes(key),
    )
  ) {
    return response(
      {
        success: false,
        error: "Invalid publication fields",
      },
      400,
    );
  }

  if (
    execute &&
    (
      !validFingerprint(
        body.expectedMeetingFingerprint,
        32,
      ) ||
      !validFingerprint(
        body.expectedScheduleFingerprint,
        64,
      )
    )
  ) {
    return response(
      {
        success: false,
        error: "Invalid publication approval",
      },
      400,
    );
  }

  // Publication verification must be explicitly
  // activated before either mode can operate.

  if (
    process.env.SMARTPUNT_V1_PUBLICATION_PREVIEW !==
      "enabled"
  ) {
    return response(
      {
        success: false,
        mode,
        status: "PUBLICATION_NOT_ACTIVATED",
        database_writes: 0,
        calculator_recalculations: 0,
        publication_authorised: false,
        execution_attempted: false,
        execution_authorised: false,
      },
      503,
    );
  }

  // Permanent publication has its own
  // independent activation control.

  if (
    execute &&
    process.env.SMARTPUNT_V1_PUBLICATION_EXECUTION !==
      "enabled"
  ) {
    return response(
      {
        success: false,
        mode,
        status: "PUBLICATION_EXECUTION_NOT_ACTIVATED",
        database_writes: 0,
        calculator_recalculations: 0,
        publication_authorised: false,
        execution_attempted: false,
        execution_authorised: false,
      },
      503,
    );
  }

  // Support a restricted controlled live test.
  //
  // This value refers to the V1 meeting ID,
  // not the Punting Form meeting ID.

  const controlledMeetingId = (
    process.env
      .SMARTPUNT_V1_CONTROLLED_PUBLICATION_MEETING_ID ??
    ""
  ).trim();

  if (
    controlledMeetingId &&
    !/^[1-9][0-9]*$/.test(
      controlledMeetingId,
    )
  ) {
    return response(
      {
        success: false,
        mode,
        error:
          "Invalid controlled publication configuration",
        database_writes: 0,
        publication_authorised: false,
        execution_attempted: false,
      },
      503,
    );
  }

  if (
    controlledMeetingId &&
    String(body.meetingId) !==
      controlledMeetingId
  ) {
    return response(
      {
        success: false,
        mode,
        status: "MEETING_NOT_AUTHORISED",
        database_writes: 0,
        calculator_recalculations: 0,
        publication_authorised: false,
        execution_attempted: false,
        execution_authorised: false,
      },
      403,
    );
  }

  // Verify the intended production database.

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

  const supabase = createClient(
    url,
    serviceKey,
    {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    },
  );

  let executionAttempted = false;
  let existingPublicationFound = false;

  try {
    // Check for an existing publication record.
    //
    // Never repeat publication when a previous
    // request may already have committed.

    const {
      data: existingPublication,
      error: existingPublicationError,
    } = await supabase
      .from(
        "smartpunt_automatic_publication_audit",
      )
      .select(
        "id,smartpunt_meeting_id," +
        "meeting_preparation_fingerprint," +
        "published_at,calculator_released_at," +
        "notification_status,vault_status," +
        "tip_evolution_status," +
        "cache_revalidation_status",
      )
      .eq(
        "smartpunt_meeting_id",
        body.meetingId,
      )
      .maybeSingle();

    if (existingPublicationError) {
      throw new Error(
        "Unable to inspect existing publication",
      );
    }

    if (existingPublication) {
      existingPublicationFound = true;

      return response(
        {
          success: false,
          mode,
          status: "PUBLICATION_ALREADY_RECORDED",
          meeting_id: body.meetingId,
          publication_id: existingPublication.id,
          published_at:
            existingPublication.published_at,
          calculator_released_at:
            existingPublication.calculator_released_at,
          database_writes: 0,
          calculator_recalculations: 0,
          publication_authorised: false,
          execution_attempted: false,
          execution_authorised: false,
          reconciliation_required: true,
        },
        409,
      );
    }

    // Independently obtain authoritative
    // V1 and V2 race schedules.

    const schedule =
      await resolvePuntingFormMeetingSchedule(
        supabase,
        body.meetingId,
      );

    if (
      schedule.status !==
        "MEETING_SCHEDULE_VERIFIED" ||
      schedule.meeting_id !== body.meetingId ||
      schedule.complete_race_coverage !== true ||
      schedule.database_writes !== 0 ||
      schedule.calculator_recalculations !== 0 ||
      schedule.publication_authorised !== false ||
      schedule.execution_authorised !== false ||
      !validFingerprint(
        schedule.schedule_fingerprint,
        64,
      ) ||
      !Number.isSafeInteger(
        schedule.race_count,
      ) ||
      schedule.race_count <= 0 ||
      schedule.provider_race_count !==
        schedule.race_count ||
      schedule.race_ids.length !==
        schedule.race_count ||
      schedule.race_schedules.length !==
        schedule.race_count
    ) {
      throw new Error(
        "Invalid complete meeting schedule",
      );
    }

    const earliestStart = Date.parse(
      schedule.earliest_scheduled_start,
    );

    if (
      !Number.isFinite(earliestStart) ||
      Date.now() >= earliestStart
    ) {
      throw new Error(
        "Meeting schedule is no longer eligible",
      );
    }

    // Independently validate every prepared race
    // and both prediction models.

    const {
      data: validation,
      error: validationError,
    } = await supabase.rpc(
      "smartpunt_validate_prepared_meeting",
      {
        p_meeting_id: body.meetingId,
        p_race_schedules:
          schedule.race_schedules,
      },
    );

    if (validationError || !validation) {
      throw new Error(
        validationError?.message ??
          "Missing meeting validation result",
      );
    }

    if (
      validation.status !== "PASS" ||
      Number(validation.meeting_id) !==
        body.meetingId ||
      validation.meeting_date !==
        schedule.meeting_date ||
      validation.scoring_version !== "v7.4" ||
      validation.meeting_preparation_verified !==
        true ||
      validation.calculator_released !== false ||
      validation.publication_authorised !== false ||
      validation.database_writes !== 0 ||
      validation.calculator_recalculations !== 0 ||
      validation.race_count !==
        schedule.race_count ||
      validation.validated_races !==
        schedule.race_count ||
      !Number.isSafeInteger(
        validation.active_runners,
      ) ||
      validation.active_runners <
        schedule.race_count * 2 ||
      validation.calculator_predictions !==
        validation.active_runners ||
      validation.power_predictions !==
        validation.active_runners ||
      !validFingerprint(
        validation.meeting_preparation_fingerprint,
        32,
      ) ||
      Date.parse(
        validation.earliest_scheduled_start,
      ) !== earliestStart ||
      !Array.isArray(
        validation.race_validations,
      ) ||
      validation.race_validations.length !==
        schedule.race_count
    ) {
      throw new Error(
        "Independent meeting validation failed",
      );
    }

    // Confirm exact race identities and
    // schedules in the database validation.

    const validatedRaceIds: number[] = [];

    let verifiedActiveRunners = 0;

    for (
      const race of validation.race_validations
    ) {
      const raceId = Number(race.race_id);

      const expectedSchedule =
        schedule.race_schedules.find(
          (item) => item.race_id === raceId,
        );

      if (
        !expectedSchedule ||
        validatedRaceIds.includes(raceId) ||
        race.status !== "PASS" ||
        Number(race.meeting_id) !==
          body.meetingId ||
        race.meeting_date !==
          schedule.meeting_date ||
        race.race_status !== "draft" ||
        race.scoring_version !== "v7.4" ||
        race.track_condition !==
          schedule.track_condition ||
        race.preparation_verified !== true ||
        race.calculator_released !== false ||
        race.publication_authorised !== false ||
        race.database_writes !== 0 ||
        race.calculator_recalculations !== 0 ||
        !Number.isSafeInteger(
          race.active_runners,
        ) ||
        race.active_runners < 2 ||
        race.calculator_predictions !==
          race.active_runners ||
        race.power_predictions !==
          race.active_runners ||
        Date.parse(race.scheduled_start) !==
          Date.parse(
            expectedSchedule.scheduled_start,
          )
      ) {
        throw new Error(
          "Individual race validation mismatch",
        );
      }

      validatedRaceIds.push(raceId);

      verifiedActiveRunners +=
        race.active_runners;
    }

    validatedRaceIds.sort(
      (a, b) => a - b,
    );

    if (
      !exactRaceIds(
        validatedRaceIds,
        schedule.race_ids,
      ) ||
      verifiedActiveRunners !==
        validation.active_runners
    ) {
      throw new Error(
        "Validated race coverage mismatch",
      );
    }

    // Repeat authoritative schedule and mapping
    // verification after database validation.

    const finalSchedule =
      await resolvePuntingFormMeetingSchedule(
        supabase,
        body.meetingId,
      );

    if (
      finalSchedule.status !==
        "MEETING_SCHEDULE_VERIFIED" ||
      finalSchedule.complete_race_coverage !==
        true ||
      finalSchedule.schedule_fingerprint !==
        schedule.schedule_fingerprint ||
      !exactRaceIds(
        finalSchedule.race_ids,
        schedule.race_ids,
      ) ||
      Date.now() >= earliestStart
    ) {
      throw new Error(
        "Meeting schedule changed during approval",
      );
    }

    const summary = {
      meeting_id: body.meetingId,

      meeting_date:
        schedule.meeting_date,

      pf_meeting_id:
        schedule.pf_meeting_id,

      track_condition:
        schedule.track_condition,

      race_count:
        schedule.race_count,

      provider_race_count:
        schedule.provider_race_count,

      race_ids:
        schedule.race_ids,

      race_schedules:
        schedule.race_schedules,

      race_mappings:
        schedule.race_mappings,

      earliest_scheduled_start:
        schedule.earliest_scheduled_start,

      schedule_fingerprint:
        schedule.schedule_fingerprint,

      meeting_preparation_fingerprint:
        validation.meeting_preparation_fingerprint,

      scoring_version:
        validation.scoring_version,

      active_runners:
        validation.active_runners,

      calculator_predictions:
        validation.calculator_predictions,

      power_predictions:
        validation.power_predictions,

      complete_race_coverage: true,
      meeting_preparation_verified: true,
      calculator_recalculations: 0,
    };

    // Preview stops here.
    // No publication RPC is called.

    if (!execute) {
      return response({
        success: true,
        mode,
        status: "PUBLICATION_PREVIEW_READY",

        ...summary,

        database_writes: 0,
        calculator_released: false,
        publication_authorised: false,
        execution_attempted: false,
        execution_authorised: false,
        reconciliation_required: false,

        elapsedMs: Date.now() - startedAt,
      });
    }

    // Execution must match both independently
    // approved fingerprints.

    if (
      validation.meeting_preparation_fingerprint !==
        body.expectedMeetingFingerprint ||
      schedule.schedule_fingerprint !==
        body.expectedScheduleFingerprint
    ) {
      return response(
        {
          success: false,
          mode,
          status: "PUBLICATION_APPROVAL_CHANGED",
          meeting_id: body.meetingId,
          database_writes: 0,
          calculator_recalculations: 0,
          publication_authorised: false,
          execution_attempted: false,
          execution_authorised: false,
          reconciliation_required: false,
        },
        409,
      );
    }

    if (Date.now() >= earliestStart) {
      throw new Error(
        "Meeting started before publication",
      );
    }

    // The database repeats complete preparation
    // validation inside the publication transaction.

    executionAttempted = true;

    const {
      data: published,
      error: publicationError,
    } = await supabase.rpc(
      "smartpunt_publish_prepared_meeting",
      {
        p_meeting_id: body.meetingId,

        p_expected_fingerprint:
          body.expectedMeetingFingerprint,

        p_race_schedules:
          finalSchedule.race_schedules,
      },
    );

    if (publicationError || !published) {
      throw new Error(
        publicationError?.message ??
          "Missing publication execution result",
      );
    }

    const publishedAt = Date.parse(
      published.published_at,
    );

    const releasedAt = Date.parse(
      published.calculator_released_at,
    );

    // Independently inspect the publication result.
    //
    // An unexpected response after execution
    // requires reconciliation, never blind retry.

    if (
      published.status !== "PUBLISHED" ||
      !Number.isSafeInteger(
        published.publication_id,
      ) ||
      published.publication_id <= 0 ||
      Number(published.meeting_id) !==
        body.meetingId ||
      published.meeting_date !==
        schedule.meeting_date ||
      published.scoring_version !== "v7.4" ||
      published.meeting_preparation_fingerprint !==
        body.expectedMeetingFingerprint ||
      !exactRaceIds(
        published.race_ids,
        schedule.race_ids,
      ) ||
      published.published_races !==
        schedule.race_count ||
      published.active_runners !==
        validation.active_runners ||
      published.calculator_predictions !==
        validation.calculator_predictions ||
      published.power_predictions !==
        validation.power_predictions ||
      published.calculator_released !== true ||
      published.publication_authorised !== true ||
      published.calculator_recalculations !== 0 ||
      published.prediction_records_modified !== 0 ||
      !Number.isFinite(publishedAt) ||
      !Number.isFinite(releasedAt) ||
      publishedAt !== releasedAt ||
      publishedAt >= earliestStart ||
      published.notification_status !== "pending" ||
      published.vault_status !== "pending" ||
      published.tip_evolution_status !== "pending" ||
      published.cache_revalidation_status !==
        "pending" ||
      published.post_publication_processing_required !==
        true
    ) {
      throw new Error(
        "Publication result requires reconciliation",
      );
    }

    console.info(
      "[SmartPunt Automatic Publication]",
      {
        meetingId: body.meetingId,
        publicationId:
          published.publication_id,
        publishedRaces:
          published.published_races,
        activeRunners:
          published.active_runners,
        elapsedMs:
          Date.now() - startedAt,
      },
    );

    return response({
      success: true,
      mode,
      status: "PUBLISHED",

      ...summary,

      publication_id:
        published.publication_id,

      published_races:
        published.published_races,

      published_at:
        published.published_at,

      calculator_released_at:
        published.calculator_released_at,

      calculator_released: true,

      prediction_records_modified: 0,

      publication_authorised: true,
      execution_attempted: true,
      execution_authorised: true,
      reconciliation_required: false,

      notification_status:
        published.notification_status,

      vault_status:
        published.vault_status,

      tip_evolution_status:
        published.tip_evolution_status,

      cache_revalidation_status:
        published.cache_revalidation_status,

      post_publication_processing_required:
        true,

      elapsedMs:
        Date.now() - startedAt,
    });

  } catch (error) {
    console.error(
      "[SmartPunt Automatic Publication Failed]",
      {
        meetingId: body.meetingId,
        mode,
        executionAttempted,
        error:
          error instanceof Error
            ? error.message
            : "Unknown publication error",
      },
    );

    const reconciliationRequired =
      executionAttempted ||
      existingPublicationFound;

    return response(
      {
        success: false,
        mode,
        status: "REVIEW_REQUIRED",

        meeting_id: body.meetingId,

        error: reconciliationRequired
          ? "Publication outcome requires reconciliation before retrying"
          : "Publication verification failed",

        execution_attempted:
          executionAttempted,

        execution_authorised:
          executionAttempted,

        reconciliation_required:
          reconciliationRequired,

        calculator_recalculations: 0,

        ...(!executionAttempted
          ? {
              database_writes: 0,
              publication_authorised: false,
            }
          : {
              publication_outcome_unknown: true,
            }),

        elapsedMs:
          Date.now() - startedAt,
      },
      executionAttempted ? 500 : 409,
    );
  }
}
