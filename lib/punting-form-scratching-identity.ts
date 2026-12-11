import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";

import {
  resolvePuntingFormScratchingEvidence,
} from "@/lib/punting-form-scratching-evidence";

export async function prepareAutomaticScratching(
  supabase: SupabaseClient,
  runnerId: number,
) {
  if (
    !Number.isSafeInteger(runnerId) ||
    runnerId <= 0
  ) {
    throw new Error("Invalid SmartPunt runner ID.");
  }

  const {
    data: runner,
    error: runnerError,
  } = await supabase
    .from("race_runners")
    .select(
      "id,race_id,horse_id,runner_number,scratched"
    )
    .eq("id", runnerId)
    .single();

  if (runnerError || !runner) {
    throw new Error("V1 runner identity unavailable.");
  }

  const {
    data: race,
    error: raceError,
  } = await supabase
    .from("races")
    .select(
      "id,meeting_id,race_number,status,abandoned_at"
    )
    .eq("id", runner.race_id)
    .single();

  if (
    raceError ||
    !race ||
    !["draft", "published"].includes(race.status) ||
    race.abandoned_at !== null
  ) {
    throw new Error("V1 race is not eligible.");
  }

  const {
    data: meeting,
    error: meetingError,
  } = await supabase
    .from("meetings")
    .select(
      "id,meeting_date,abandoned_at,calculator_released_at"
    )
    .eq("id", race.meeting_id)
    .single();

  if (
    meetingError ||
    !meeting ||
    meeting.abandoned_at !== null
  ) {
    throw new Error("V1 meeting is not eligible.");
  }

  const {
    data: meetingMap,
    error: meetingMapError,
  } = await supabase
    .from("pf_meeting_map")
    .select(
      "pf_meeting_id,smartpunt_meeting_id"
    )
    .eq("smartpunt_meeting_id", meeting.id)
    .single();

  if (meetingMapError || !meetingMap) {
    throw new Error("V1 meeting mapping unavailable.");
  }

  const {
    data: raceMap,
    error: raceMapError,
  } = await supabase
    .from("pf_race_map")
    .select(
      "pf_race_id,pf_meeting_id,smartpunt_race_id"
    )
    .eq("smartpunt_race_id", race.id)
    .single();

  if (
    raceMapError ||
    !raceMap ||
    String(raceMap.pf_meeting_id) !==
      String(meetingMap.pf_meeting_id)
  ) {
    throw new Error("V1 race mapping mismatch.");
  }

  const {
    data: runnerMap,
    error: runnerMapError,
  } = await supabase
    .from("pf_runner_map")
    .select(
      "pf_race_id,pf_runner_id,smartpunt_runner_id,smartpunt_horse_id"
    )
    .eq("smartpunt_runner_id", runnerId)
    .single();

  if (
    runnerMapError ||
    !runnerMap ||
    String(runnerMap.pf_race_id) !==
      String(raceMap.pf_race_id) ||
    String(runnerMap.smartpunt_horse_id) !==
      String(runner.horse_id)
  ) {
    throw new Error("V1 runner mapping mismatch.");
  }

  const evidence =
    await resolvePuntingFormScratchingEvidence({
      raceId: Number(race.id),
      meetingDate: meeting.meeting_date,
      raceNumber: Number(race.race_number),
      runnerNumber: Number(runner.runner_number),
      pfMeetingId: meetingMap.pf_meeting_id,
      pfRaceId: raceMap.pf_race_id,
      pfRunnerId: runnerMap.pf_runner_id,
    });

  return {
    runnerId,
    raceId: Number(race.id),

    alreadyScratched: runner.scratched === true,

    refreshExpected:
      race.status === "published" &&
      meeting.calculator_released_at !== null,

    evidence,
  };
}
