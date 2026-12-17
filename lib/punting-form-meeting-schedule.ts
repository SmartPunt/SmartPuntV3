import "server-only";

import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

import { v2Rows } from "@/lib/v2-explorer";

import {
  resolvePuntingFormRaceSchedule,
} from "@/lib/punting-form-race-schedule";

type MeetingRaceSchedule = {
  race_id: number;
  scheduled_start: string;
};

type VerifiedRaceMapping = {
  race_id: number;
  race_number: number;
  pf_race_id: string;
  scheduled_start: string;
  place_terms: string;
};

function positiveId(value: unknown): string {
  const text = String(value ?? "");

  if (!/^[1-9][0-9]*$/.test(text)) {
    throw new Error("Invalid meeting schedule identity.");
  }

  return text;
}

function safePositiveInteger(value: unknown): number {
  const number = Number(positiveId(value));

  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new Error("Invalid numeric schedule identity.");
  }

  return number;
}

function meetingDate(value: unknown): string {
  const text =
    value instanceof Date
      ? value.toISOString().slice(0, 10)
      : String(value ?? "");

  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    throw new Error("Invalid meeting date.");
  }

  return text;
}
function providerStartTime(value: unknown): string {
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) {
      throw new Error("Invalid provider start time.");
    }

    return value.toISOString();
  }

  if (typeof value !== "string") {
    throw new Error("Missing provider start time.");
  }

  const text = value.trim();

  if (!/(Z|[+-]\d{2}(?::?\d{2})?)$/i.test(text)) {
    throw new Error(
      "Provider start time has no explicit timezone."
    );
  }

  const date = new Date(
    text
      .replace(" ", "T")
      .replace(/([+-]\d{2})$/, "$1:00")
  );

  if (!Number.isFinite(date.getTime())) {
    throw new Error("Invalid provider start time.");
  }

  return date.toISOString();
}
function providerRaceSnapshot(
  rows: Record<string, unknown>[]
): string {
  const normalised = rows.map((race) => ({
    race_id: positiveId(race.race_id),
    meeting_id: positiveId(race.meeting_id),
    race_number: safePositiveInteger(
      race.race_number
    ),
    start_time_utc: providerStartTime(
      race.start_time_utc
    ),
  }));

  normalised.sort((a, b) =>
    a.race_id.localeCompare(b.race_id)
  );

  return JSON.stringify(normalised);
}
function perthToday(): string {
  const parts = new Intl.DateTimeFormat("en-AU", {
    timeZone: "Australia/Perth",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());

  const year = parts.find(
    (part) => part.type === "year"
  )?.value;

  const month = parts.find(
    (part) => part.type === "month"
  )?.value;

  const day = parts.find(
    (part) => part.type === "day"
  )?.value;

  return `${year}-${month}-${day}`;
}

export async function resolvePuntingFormMeetingSchedule(
  supabase: SupabaseClient,
  smartpuntMeetingId: number,
  readRows: typeof v2Rows = v2Rows,
) {
  if (
    !Number.isSafeInteger(smartpuntMeetingId) ||
    smartpuntMeetingId <= 0
  ) {
    throw new Error("Invalid SmartPunt meeting ID.");
  }

  // Read the current V1 meeting.

  const {
    data: meeting,
    error: meetingError,
  } = await supabase
    .from("meetings")
    .select(
      "id,meeting_date,track_condition,abandoned_at,calculator_released_at"
    )
    .eq("id", smartpuntMeetingId)
    .maybeSingle();

  if (meetingError || !meeting) {
    throw new Error("V1 meeting unavailable.");
  }

  if (
    safePositiveInteger(meeting.id) !==
      smartpuntMeetingId ||
    meeting.abandoned_at !== null ||
    meeting.calculator_released_at !== null
  ) {
    throw new Error("V1 meeting is not eligible.");
  }

  const date = meetingDate(meeting.meeting_date);

  if (date < perthToday()) {
    throw new Error("V1 meeting date has passed.");
  }

  if (
    !["Good", "Soft", "Heavy", "Synthetic"].includes(
      meeting.track_condition
    )
  ) {
    throw new Error("Invalid V1 meeting condition.");
  }

  // Resolve the exact provider meeting identity.

  const {
    data: meetingMapping,
    error: meetingMappingError,
  } = await supabase
    .from("pf_meeting_map")
    .select(
      "pf_meeting_id,smartpunt_meeting_id"
    )
    .eq(
      "smartpunt_meeting_id",
      smartpuntMeetingId
    )
    .maybeSingle();

  if (meetingMappingError || !meetingMapping) {
    throw new Error("V1 meeting mapping unavailable.");
  }

  if (
    safePositiveInteger(
      meetingMapping.smartpunt_meeting_id
    ) !== smartpuntMeetingId
  ) {
    throw new Error("V1 meeting mapping mismatch.");
  }

  const pfMeetingId = positiveId(
    meetingMapping.pf_meeting_id
  );

  // Confirm the reverse meeting mapping.

  const {
    data: reverseMeetingMapping,
    error: reverseMeetingMappingError,
  } = await supabase
    .from("pf_meeting_map")
    .select(
      "pf_meeting_id,smartpunt_meeting_id"
    )
    .eq("pf_meeting_id", pfMeetingId)
    .maybeSingle();

  if (
    reverseMeetingMappingError ||
    !reverseMeetingMapping ||
    safePositiveInteger(
      reverseMeetingMapping.smartpunt_meeting_id
    ) !== smartpuntMeetingId ||
    positiveId(
      reverseMeetingMapping.pf_meeting_id
    ) !== pfMeetingId
  ) {
    throw new Error(
      "Reverse meeting mapping mismatch."
    );
  }

  // Independently verify the V2 meeting.

  const providerMeetings = await readRows(
    "meetings",
    {
      select: "meeting_id,meeting_date",
      filters: {
        meeting_id: pfMeetingId,
      },
      limit: 2,
    }
  );

  if (
    providerMeetings.length !== 1 ||
    positiveId(
      providerMeetings[0].meeting_id
    ) !== pfMeetingId ||
    meetingDate(
      providerMeetings[0].meeting_date
    ) !== date
  ) {
    throw new Error("V2 meeting identity mismatch.");
  }

  // Obtain the complete V1 race set.

  const {
    data: localRaces,
    error: localRaceError,
    count: localRaceCount,
  } = await supabase
    .from("races")
    .select(
      "id,meeting_id,race_number,status,published_at,abandoned_at,track_condition,place_terms",
      { count: "exact" }
    )
    .eq("meeting_id", smartpuntMeetingId)
    .order("id", { ascending: true })
    .limit(100);

  if (
    localRaceError ||
    !localRaces ||
    localRaces.length === 0 ||
    localRaces.length >= 100 ||
    localRaceCount !== localRaces.length
  ) {
    throw new Error(
      "Complete V1 race coverage unavailable."
    );
  }

  // Obtain the complete provider race set.
  //
  // Reject the retrieval limit rather than
  // silently accept potentially truncated data.

  const providerRaces = await readRows("races", {
    select:
      "race_id,meeting_id,race_number,start_time_utc",
    filters: {
      meeting_id: pfMeetingId,
    },
    order: "race_id.asc",
    limit: 100,
  });

  if (
    providerRaces.length === 0 ||
    providerRaces.length >= 100 ||
    providerRaces.length !== localRaces.length
  ) {
    throw new Error(
      "V1 and V2 race coverage mismatch."
    );
  }

  const providerById = new Map<
    string,
    Record<string, unknown>
  >();

  const providerRaceNumbers = new Set<number>();

  for (const race of providerRaces) {
    const raceId = positiveId(race.race_id);

    const raceNumber = safePositiveInteger(
      race.race_number
    );

    if (
      positiveId(race.meeting_id) !== pfMeetingId ||
      providerById.has(raceId) ||
      providerRaceNumbers.has(raceNumber)
    ) {
      throw new Error(
        "Invalid or duplicate V2 race identity."
      );
    }

    providerById.set(raceId, race);
    providerRaceNumbers.add(raceNumber);
  }

  const localRaceIds = new Set<number>();
  const localRaceNumbers = new Set<number>();

  for (const race of localRaces) {
    const raceId = safePositiveInteger(race.id);

    const raceNumber = safePositiveInteger(
      race.race_number
    );

    if (
      safePositiveInteger(race.meeting_id) !==
        smartpuntMeetingId ||
      race.status !== "draft" ||
      race.published_at !== null ||
      race.abandoned_at !== null ||
      race.track_condition !==
        meeting.track_condition ||
      !["win_only", "top_2", "top_3"].includes(
        race.place_terms
      ) ||
      localRaceIds.has(raceId) ||
      localRaceNumbers.has(raceNumber)
    ) {
      throw new Error(
        "Invalid or duplicate V1 race identity."
      );
    }

    localRaceIds.add(raceId);
    localRaceNumbers.add(raceNumber);
  }

  // Read all mappings belonging to the provider
  // meeting, including any unexpected mappings.

  const {
    data: mappings,
    error: mappingError,
    count: mappingCount,
  } = await supabase
    .from("pf_race_map")
    .select(
      "pf_race_id,pf_meeting_id,smartpunt_race_id",
      { count: "exact" }
    )
    .eq("pf_meeting_id", pfMeetingId)
    .limit(100);

  if (
    mappingError ||
    !mappings ||
    mappings.length !== localRaces.length ||
    mappingCount !== mappings.length
  ) {
    throw new Error(
      "Complete race mapping coverage unavailable."
    );
  }

  const mappingsByLocalId = new Map<number, string>();
  const mappedProviderIds = new Set<string>();

  for (const mapping of mappings) {
    const localId = safePositiveInteger(
      mapping.smartpunt_race_id
    );

    const providerId = positiveId(
      mapping.pf_race_id
    );

    if (
      positiveId(mapping.pf_meeting_id) !==
        pfMeetingId ||
      !localRaceIds.has(localId) ||
      !providerById.has(providerId) ||
      mappingsByLocalId.has(localId) ||
      mappedProviderIds.has(providerId)
    ) {
      throw new Error(
        "Invalid or duplicate race mapping."
      );
    }

    mappingsByLocalId.set(localId, providerId);
    mappedProviderIds.add(providerId);
  }

  // Check mappings in the opposite direction.
  //
  // This also detects a local race mapped to
  // another provider meeting.

  const {
    data: reverseMappings,
    error: reverseMappingError,
    count: reverseMappingCount,
  } = await supabase
    .from("pf_race_map")
    .select(
      "pf_race_id,pf_meeting_id,smartpunt_race_id",
      { count: "exact" }
    )
    .in(
      "smartpunt_race_id",
      Array.from(localRaceIds)
    )
    .limit(100);

  if (
    reverseMappingError ||
    !reverseMappings ||
    reverseMappings.length !== localRaces.length ||
    reverseMappingCount !== reverseMappings.length
  ) {
    throw new Error(
      "Reverse race mapping coverage mismatch."
    );
  }

  const reverseLocalIds = new Set<number>();

  for (const mapping of reverseMappings) {
    const localId = safePositiveInteger(
      mapping.smartpunt_race_id
    );

    if (
      reverseLocalIds.has(localId) ||
      positiveId(mapping.pf_meeting_id) !==
        pfMeetingId ||
      mappingsByLocalId.get(localId) !==
        positiveId(mapping.pf_race_id)
    ) {
      throw new Error(
        "Reverse race mapping identity mismatch."
      );
    }

    reverseLocalIds.add(localId);
  }

  const verifiedRaces: VerifiedRaceMapping[] = [];

  // Independently verify every individual schedule
  // using our existing production schedule resolver.

  for (const race of localRaces) {
    const raceId = safePositiveInteger(race.id);

    const raceNumber = safePositiveInteger(
      race.race_number
    );

    const pfRaceId = mappingsByLocalId.get(raceId);

    if (!pfRaceId) {
      throw new Error("Missing V1 race mapping.");
    }

    const providerRace = providerById.get(pfRaceId);

    if (
      !providerRace ||
      safePositiveInteger(
        providerRace.race_number
      ) !== raceNumber
    ) {
      throw new Error(
        "Provider race number mismatch."
      );
    }

    const schedule =
      await resolvePuntingFormRaceSchedule(
        {
          raceId,
          meetingDate: date,
          raceNumber,
          pfMeetingId,
          pfRaceId,
        },
        readRows
      );

    if (
      schedule.status !== "BEFORE_START" ||
      schedule.raceId !== raceId ||
      schedule.pfMeetingId !== pfMeetingId ||
      schedule.pfRaceId !== pfRaceId ||
      schedule.meetingDate !== date ||
      schedule.raceNumber !== raceNumber ||
      schedule.executionAuthorised !== false
    ) {
      throw new Error(
        "Race schedule is not eligible."
      );
    }

    if (
      providerStartTime(
        providerRace.start_time_utc
      ) !== schedule.scheduledStartUtc
    ) {
      throw new Error(
        "Individual race schedule differs from provider meeting snapshot."
      );
    }

    verifiedRaces.push({
      race_id: raceId,
      race_number: raceNumber,
      pf_race_id: pfRaceId,
      scheduled_start: schedule.scheduledStartUtc,
      place_terms: race.place_terms,
    });
  }

  verifiedRaces.sort(
    (a, b) => a.race_id - b.race_id
  );

  // Repeat the complete provider race read to detect
  // changes during individual schedule verification.

  const finalProviderRaces = await readRows(
    "races",
    {
      select:
        "race_id,meeting_id,race_number,start_time_utc",
      filters: {
        meeting_id: pfMeetingId,
      },
      order: "race_id.asc",
      limit: 100,
    }
  );

  if (
    providerRaceSnapshot(finalProviderRaces) !==
    providerRaceSnapshot(providerRaces)
  ) {
    throw new Error(
      "Provider race set changed during verification."
    );
  }

  if (
    verifiedRaces.length !== localRaces.length ||
    verifiedRaces.length !== providerRaces.length
  ) {
    throw new Error(
      "Final meeting schedule coverage mismatch."
    );
  }

  const raceSchedules: MeetingRaceSchedule[] =
    verifiedRaces.map((race) => ({
      race_id: race.race_id,
      scheduled_start: race.scheduled_start,
    }));

  const earliestStart = Math.min(
    ...raceSchedules.map((race) =>
      Date.parse(race.scheduled_start)
    )
  );

  if (
    !Number.isFinite(earliestStart) ||
    Date.now() >= earliestStart
  ) {
    throw new Error(
      "Meeting commencement protection triggered."
    );
  }

  // Stable approval fingerprint.
  //
  // Do not include checked-at timestamps because
  // preview and execution must produce the same
  // fingerprint when the meeting is unchanged.

  const approvalPayload = {
    version: 1,
    meeting_id: smartpuntMeetingId,
    meeting_date: date,
    pf_meeting_id: pfMeetingId,
    track_condition: meeting.track_condition,
    race_count: verifiedRaces.length,
    races: verifiedRaces,
  };

  const scheduleFingerprint = createHash("sha256")
    .update(JSON.stringify(approvalPayload))
    .digest("hex");

  return {
    status: "MEETING_SCHEDULE_VERIFIED" as const,

    meeting_id: smartpuntMeetingId,
    meeting_date: date,
    pf_meeting_id: pfMeetingId,

    track_condition: meeting.track_condition,

    race_count: verifiedRaces.length,
    provider_race_count: providerRaces.length,

    race_ids: verifiedRaces.map(
      (race) => race.race_id
    ),

    race_schedules: raceSchedules,
    race_mappings: verifiedRaces,

    earliest_scheduled_start:
      new Date(earliestStart).toISOString(),

    schedule_fingerprint: scheduleFingerprint,

    checked_at: new Date().toISOString(),

    complete_race_coverage: true,
    database_writes: 0,
    calculator_recalculations: 0,
    publication_authorised: false,
    execution_authorised: false,
  };
}
