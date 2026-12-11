import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";

import {
  resolvePuntingFormScratchingEvidence,
} from "@/lib/punting-form-scratching-evidence";

import {
  createPuntingFormPreviewCache,
} from "@/lib/punting-form-preview-cache";

const MAX_BATCH_SIZE = 25;

function uniqueIds(values: unknown[]): number[] {
  const ids = values.map(Number);

  if (
    ids.some(
      (id) =>
        !Number.isSafeInteger(id) ||
        id <= 0,
    )
  ) {
    throw new Error("Invalid batch identity.");
  }

  return [...new Set(ids)];
}

function requireUnique<T>(
  rows: T[],
  key: (row: T) => unknown,
  expected: unknown,
): T {
  const matches = rows.filter(
    (row) =>
      String(key(row)) === String(expected),
  );

  if (matches.length !== 1) {
    throw new Error(
      "Missing or duplicate batch identity.",
    );
  }

  return matches[0];
}

export async function prepareAutomaticScratchingBatch(
  supabase: SupabaseClient,
  runnerIds: number[],
) {
  if (
    !Array.isArray(runnerIds) ||
    runnerIds.length < 1 ||
    runnerIds.length > MAX_BATCH_SIZE ||
    runnerIds.some(
      (id) =>
        !Number.isSafeInteger(id) ||
        id <= 0,
    ) ||
    new Set(runnerIds).size !== runnerIds.length
  ) {
    throw new Error(
      "Invalid scratching preview batch.",
    );
  }

  const cache = createPuntingFormPreviewCache();

  const {
    data: runners,
    error: runnerError,
  } = await supabase
    .from("race_runners")
    .select(
      "id,race_id,horse_id,runner_number,scratched",
    )
    .in("id", runnerIds);

  if (runnerError || !runners) {
    throw new Error(
      "V1 batch runner lookup failed.",
    );
  }

  if (runners.length !== runnerIds.length) {
    throw new Error(
      "V1 batch runner coverage mismatch.",
    );
  }

  const raceIds = uniqueIds(
    runners.map((runner) => runner.race_id),
  );

  const {
    data: races,
    error: raceError,
  } = await supabase
    .from("races")
    .select(
      "id,meeting_id,race_number,status,abandoned_at",
    )
    .in("id", raceIds);

  if (raceError || !races) {
    throw new Error(
      "V1 batch race lookup failed.",
    );
  }

  const meetingIds = uniqueIds(
    races.map((race) => race.meeting_id),
  );

  if (
    races.length !== raceIds.length ||
    meetingIds.length === 0
  ) {
    throw new Error(
      "V1 batch race coverage mismatch.",
    );
  }

  const [
    meetingResult,
    meetingMapResult,
    raceMapResult,
    runnerMapResult,
  ] = await Promise.all([
    supabase
      .from("meetings")
      .select(
        "id,meeting_date,abandoned_at,calculator_released_at",
      )
      .in("id", meetingIds),

    supabase
      .from("pf_meeting_map")
      .select(
        "pf_meeting_id,smartpunt_meeting_id",
      )
      .in("smartpunt_meeting_id", meetingIds),

    supabase
      .from("pf_race_map")
      .select(
        "pf_race_id,pf_meeting_id,smartpunt_race_id",
      )
      .in("smartpunt_race_id", raceIds),

    supabase
      .from("pf_runner_map")
      .select(
        "pf_race_id,pf_runner_id,smartpunt_runner_id,smartpunt_horse_id",
      )
      .in("smartpunt_runner_id", runnerIds),
  ]);

  if (
    meetingResult.error ||
    meetingMapResult.error ||
    raceMapResult.error ||
    runnerMapResult.error ||
    !meetingResult.data ||
    !meetingMapResult.data ||
    !raceMapResult.data ||
    !runnerMapResult.data
  ) {
    throw new Error(
      "V1 batch meeting or mapping lookup failed.",
    );
  }

  const meetings = meetingResult.data;
  const meetingMaps = meetingMapResult.data;
  const raceMaps = raceMapResult.data;
  const runnerMaps = runnerMapResult.data;

  const previews = [];
  const failures = [];

  for (const runnerId of runnerIds) {
    try {
      const runner = requireUnique(
        runners,
        (row) => row.id,
        runnerId,
      );

      const race = requireUnique(
        races,
        (row) => row.id,
        runner.race_id,
      );

      if (
        !["draft", "published"].includes(
          race.status,
        ) ||
        race.abandoned_at !== null
      ) {
        throw new Error(
          "V1 race is not eligible.",
        );
      }

      const meeting = requireUnique(
        meetings,
        (row) => row.id,
        race.meeting_id,
      );

      if (meeting.abandoned_at !== null) {
        throw new Error(
          "V1 meeting is not eligible.",
        );
      }

      const meetingMap = requireUnique(
        meetingMaps,
        (row) => row.smartpunt_meeting_id,
        meeting.id,
      );

      const raceMap = requireUnique(
        raceMaps,
        (row) => row.smartpunt_race_id,
        race.id,
      );

      if (
        String(raceMap.pf_meeting_id) !==
        String(meetingMap.pf_meeting_id)
      ) {
        throw new Error(
          "V1 race mapping mismatch.",
        );
      }

      const runnerMap = requireUnique(
        runnerMaps,
        (row) => row.smartpunt_runner_id,
        runnerId,
      );

      if (
        String(runnerMap.pf_race_id) !==
          String(raceMap.pf_race_id) ||
        String(runnerMap.smartpunt_horse_id) !==
          String(runner.horse_id)
      ) {
        throw new Error(
          "V1 runner mapping mismatch.",
        );
      }

      const evidence =
        await resolvePuntingFormScratchingEvidence(
          {
            raceId: Number(race.id),
            meetingDate: meeting.meeting_date,
            raceNumber: Number(race.race_number),
            runnerNumber: Number(
              runner.runner_number,
            ),
            pfMeetingId:
              meetingMap.pf_meeting_id,
            pfRaceId:
              raceMap.pf_race_id,
            pfRunnerId:
              runnerMap.pf_runner_id,
          },
          cache.readRows,
        );

      previews.push({
        runnerId,
        raceId: Number(race.id),

        alreadyScratched:
          runner.scratched === true,

        refreshExpected:
          race.status === "published" &&
          meeting.calculator_released_at !== null,

        evidence,
      });

    } catch (error) {
      console.warn(
        "[SmartPunt Batch Scratching Preview]",
        {
          runnerId,
          error:
            error instanceof Error
              ? error.message
              : "Unknown validation error",
        },
      );

      failures.push({
        runnerId,
        status: "REVIEW_REQUIRED",
        error: "Scratching validation failed.",
      });
    }
  }

  return {
    requestedCount: runnerIds.length,
    successfulCount: previews.length,
    failedCount: failures.length,
    previews,
    failures,
    databaseWrites: 0,
    calculatorRecalculations: 0,
    executionAuthorised: false,
  };
}
