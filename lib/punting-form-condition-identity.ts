import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";

import { v2Rows } from "@/lib/v2-explorer";

import {
  isSmartPuntTrackCondition,
  resolvePuntingFormConditionEvidence,
} from "@/lib/punting-form-condition-evidence";

import {
  resolvePuntingFormRaceSchedule,
} from "@/lib/punting-form-race-schedule";

function positiveId(value: unknown): string {
  const text = String(value ?? "").trim();

  if (!/^[1-9][0-9]*$/.test(text)) {
    throw new Error("Invalid condition maintenance identity.");
  }

  return text;
}

function positiveNumber(value: unknown): number {
  const number = Number(positiveId(value));

  if (!Number.isSafeInteger(number)) {
    throw new Error("Unsafe condition maintenance identity.");
  }

  return number;
}

export async function prepareAutomaticConditionChange(
  supabase: SupabaseClient,
  meetingId: number,
) {
  // ==================================================
  // 1. VALIDATE SMARTPUNT MEETING
  // ==================================================

  if (
    !Number.isSafeInteger(meetingId) ||
    meetingId <= 0
  ) {
    throw new Error("Invalid SmartPunt meeting ID.");
  }

  const {
    data: meeting,
    error: meetingError,
  } = await supabase
    .from("meetings")
    .select(
      "id,meeting_date,track_condition,abandoned_at,calculator_released_at"
    )
    .eq("id", meetingId)
    .single();

  if (
    meetingError ||
    !meeting ||
    meeting.abandoned_at !== null ||
    !isSmartPuntTrackCondition(
      meeting.track_condition
    )
  ) {
    throw new Error(
      "V1 meeting is not eligible for condition maintenance."
    );
  }

  const expectedCondition =
    meeting.track_condition;

  // ==================================================
  // 2. VALIDATE MEETING MAPPING
  // ==================================================

  const {
    data: meetingMap,
    error: meetingMapError,
  } = await supabase
    .from("pf_meeting_map")
    .select(
      "pf_meeting_id,smartpunt_meeting_id"
    )
    .eq("smartpunt_meeting_id", meetingId)
    .single();

  if (
    meetingMapError ||
    !meetingMap ||
    positiveNumber(
      meetingMap.smartpunt_meeting_id
    ) !== meetingId
  ) {
    throw new Error(
      "V1 condition meeting mapping unavailable."
    );
  }

  const pfMeetingId = positiveId(
    meetingMap.pf_meeting_id
  );

  // ==================================================
  // 3. RETRIEVE VERIFIED CONDITION EVIDENCE
  // ==================================================

  const evidence =
    await resolvePuntingFormConditionEvidence({
      meetingId,
      meetingDate: meeting.meeting_date,
      pfMeetingId,
    });

  // ==================================================
  // 4. RETRIEVE COMPLETE V1 RACE FIELD
  // ==================================================

  const {
    data: races,
    error: racesError,
  } = await supabase
    .from("races")
    .select(
      "id,meeting_id,race_number,status,track_condition,abandoned_at"
    )
    .eq("meeting_id", meetingId)
    .order("id", { ascending: true });

  if (
    racesError ||
    !races ||
    races.length === 0
  ) {
    throw new Error(
      "V1 condition race field unavailable."
    );
  }

  const raceIds = races.map(
    (race) => positiveNumber(race.id)
  );

  const raceNumbers = races.map(
    (race) => positiveNumber(race.race_number)
  );

  if (
    new Set(raceIds).size !== races.length ||
    new Set(raceNumbers).size !== races.length
  ) {
    throw new Error(
      "Duplicate V1 race identity requires review."
    );
  }

  for (const race of races) {
    if (
      positiveNumber(race.meeting_id) !== meetingId ||
      !["draft", "published", "closed"].includes(
        race.status
      )
    ) {
      throw new Error(
        "Invalid V1 condition race identity or status."
      );
    }
  }

  // ==================================================
  // 5. VERIFY COMPLETE RACE MAPPINGS
  // ==================================================

  const {
    data: raceMaps,
    error: raceMapsError,
  } = await supabase
    .from("pf_race_map")
    .select(
      "pf_race_id,pf_meeting_id,smartpunt_race_id"
    )
    .eq("pf_meeting_id", pfMeetingId);

  if (
    raceMapsError ||
    !raceMaps ||
    raceMaps.length !== races.length
  ) {
    throw new Error(
      "V1 condition race mapping coverage mismatch."
    );
  }

  const mappings = new Map<number, string>();

  const mappedPfRaceIds = new Set<string>();

  for (const mapping of raceMaps) {
    const raceId = positiveNumber(
      mapping.smartpunt_race_id
    );

    const pfRaceId = positiveId(
      mapping.pf_race_id
    );

    if (
      positiveId(mapping.pf_meeting_id) !==
        pfMeetingId ||
      !raceIds.includes(raceId) ||
      mappings.has(raceId) ||
      mappedPfRaceIds.has(pfRaceId)
    ) {
      throw new Error(
        "Conflicting condition race mapping."
      );
    }

    mappings.set(raceId, pfRaceId);

    mappedPfRaceIds.add(pfRaceId);
  }

  // ==================================================
  // 6. VERIFY COMPLETE V2 RACE COVERAGE
  // ==================================================

  const warehouseRaces = await v2Rows(
    "races",
    {
      select:
        "race_id,meeting_id,race_number,start_time_utc",

      filters: {
        meeting_id: pfMeetingId,
      },

      limit: races.length + 1,
    }
  );

  if (
    warehouseRaces.length !== races.length
  ) {
    throw new Error(
      "V1 and V2 condition race counts differ."
    );
  }

  const warehouseIds = new Set<string>();

  for (const warehouseRace of warehouseRaces) {
    const pfRaceId = positiveId(
      warehouseRace.race_id
    );

    if (
      positiveId(warehouseRace.meeting_id) !==
        pfMeetingId ||
      !mappedPfRaceIds.has(pfRaceId) ||
      warehouseIds.has(pfRaceId)
    ) {
      throw new Error(
        "V2 condition race coverage mismatch."
      );
    }

    warehouseIds.add(pfRaceId);
  }

  // ==================================================
  // 7. VERIFY AUTHORITATIVE RACE SCHEDULES
  // ==================================================

  const raceSchedules: {
    race_id: number;
    pf_race_id: string;
    scheduled_start: string;
  }[] = [];

  const upcomingRaceIds: number[] = [];
  const protectedRaceIds: number[] = [];
  const expectedRefreshRaceIds: number[] = [];

  for (const race of races) {
    const raceId = positiveNumber(race.id);

    const pfRaceId = mappings.get(raceId);

    if (!pfRaceId) {
      throw new Error(
        "Missing condition race mapping."
      );
    }

    const schedule =
      await resolvePuntingFormRaceSchedule({
        raceId,

        meetingDate: meeting.meeting_date,

        raceNumber: positiveNumber(
          race.race_number
        ),

        pfMeetingId,
        pfRaceId,
      });

    if (schedule.status === "UNMAPPED") {
      throw new Error(
        "Unmapped condition race schedule."
      );
    }

    if (
      schedule.raceId !== raceId ||
      schedule.pfMeetingId !== pfMeetingId ||
      schedule.pfRaceId !== pfRaceId ||
      schedule.meetingDate !==
        meeting.meeting_date
    ) {
      throw new Error(
        "Condition race schedule identity mismatch."
      );
    }

    const scheduledStart = new Date(
      schedule.scheduledStartUtc
    );

    if (
      !Number.isFinite(
        scheduledStart.getTime()
      ) ||
      scheduledStart.getUTCMilliseconds() !== 0
    ) {
      throw new Error(
        "Invalid condition race start precision."
      );
    }

    // Match the installed SQL timestamp contract.

    const scheduledStartUtc =
      scheduledStart
        .toISOString()
        .replace(".000Z", "Z");

    raceSchedules.push({
      race_id: raceId,
      pf_race_id: pfRaceId,
      scheduled_start: scheduledStartUtc,
    });

    const protectedRace =
      schedule.status === "START_TIME_PASSED" ||
      scheduledStart.getTime() <= Date.now() ||
      race.status === "closed" ||
      race.abandoned_at !== null;

    if (protectedRace) {
      protectedRaceIds.push(raceId);
      continue;
    }

    if (
      race.track_condition !== expectedCondition
    ) {
      throw new Error(
        `Upcoming race condition baseline mismatch: ${raceId}.`
      );
    }

    upcomingRaceIds.push(raceId);

    if (
      race.status === "published" &&
      meeting.calculator_released_at !== null &&
      evidence.trackCondition !== expectedCondition
    ) {
      expectedRefreshRaceIds.push(raceId);
    }
  }

  // ==================================================
  // 8. CHECK INTERVENING MANUAL CONDITION CHANGES
  // ==================================================

  const {
    data: hasNewerManualConditionChange,
    error: manualChangesError,
  } = await supabase.rpc(
    "smartpunt_has_newer_manual_condition_change",
    {
      p_smartpunt_meeting_id: meetingId,
      p_evidence_collected_at:
        evidence.evidenceCollectedAtUtc,
    }
  );

  if (
    manualChangesError ||
    typeof hasNewerManualConditionChange !== "boolean"
  ) {
    console.error(
      "[SmartPunt Condition History Check]",
      {
        meetingId,
        code: manualChangesError?.code ?? null,
        message: manualChangesError?.message ?? null,
      }
    );

    throw new Error(
      "Manual condition maintenance history unavailable."
    );
  }

  if (hasNewerManualConditionChange === true) {
    throw new Error(
      "Manual condition change requires newer provider evidence."
    );
  }

  // ==================================================
  // 9. RECHECK MEETING BASELINE
  // ==================================================

  const {
    data: currentMeeting,
    error: currentMeetingError,
  } = await supabase
    .from("meetings")
    .select(
      "id,meeting_date,track_condition,abandoned_at,calculator_released_at"
    )
    .eq("id", meetingId)
    .single();

  if (
    currentMeetingError ||
    !currentMeeting ||
    currentMeeting.meeting_date !==
      meeting.meeting_date ||
    currentMeeting.track_condition !==
      expectedCondition ||
    currentMeeting.abandoned_at !== null ||
    currentMeeting.calculator_released_at !==
      meeting.calculator_released_at
  ) {
    throw new Error(
      "V1 meeting changed during condition preparation."
    );
  }

  // ==================================================
  // 10. RECHECK EVIDENCE BEFORE RETURNING
  // ==================================================

  const finalEvidence =
    await resolvePuntingFormConditionEvidence({
      meetingId,
      meetingDate: meeting.meeting_date,
      pfMeetingId,
    });

  if (
    finalEvidence.evidenceSnapshotId !==
      evidence.evidenceSnapshotId ||
    finalEvidence.evidenceCollectedAtUtc !==
      evidence.evidenceCollectedAtUtc ||
    finalEvidence.trackCondition !==
      evidence.trackCondition
  ) {
    throw new Error(
      "Condition evidence changed during preparation."
    );
  }

  // ==================================================
  // 11. RETURN VERIFIED PREPARATION
  // ==================================================

  const status =
    upcomingRaceIds.length === 0
      ? "NO_REMAINING_ELIGIBLE_RACES"
      : expectedCondition ===
          finalEvidence.trackCondition
        ? "NO_CHANGE_REQUIRED"
        : "CONDITION_CHANGE_CANDIDATE";

  return {
    status,

    meetingId,

    meetingDate: meeting.meeting_date,

    pfMeetingId,

    expectedCondition,

    newCondition:
      finalEvidence.trackCondition,

    raceCount: races.length,

    raceSchedules,

    upcomingRaceIds,

    protectedRaceIds,

    expectedRefreshRaceIds,

    evidence: finalEvidence,

    database_writes: 0,

    calculator_recalculations: 0,

    execution_authorised: false as const,
  };
}
