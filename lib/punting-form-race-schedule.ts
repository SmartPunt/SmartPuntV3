
import "server-only";

import { v2Rows } from "@/lib/v2-explorer";

type RaceScheduleInput = {
  raceId: number;
  meetingDate: string;
  raceNumber: number;
  pfMeetingId: number | string | null;
  pfRaceId: number | string | null;
};

type RaceScheduleResult =
  | {
      status: "UNMAPPED";
      raceId: number;
      executionAuthorised: false;
    }
  | {
      status: "BEFORE_START" | "START_TIME_PASSED";
      raceId: number;
      pfMeetingId: string;
      pfRaceId: string;
      meetingDate: string;
      raceNumber: number;
      scheduledStartUtc: string;
      checkedAtUtc: string;
      executionAuthorised: false;
    };

function positiveId(value: unknown): string {
  const text = String(value ?? "").trim();

  if (!/^[1-9][0-9]*$/.test(text)) {
    throw new Error("Invalid race schedule identity.");
  }

  return text;
}

function perthDate(value: Date): string {
  const parts = new Intl.DateTimeFormat("en-AU", {
    timeZone: "Australia/Perth",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(value);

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

function normaliseMeetingDate(value: unknown): string {
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) {
      throw new Error("Invalid V2 meeting date.");
    }

    return value.toISOString().slice(0, 10);
  }

  const text = String(value ?? "");

  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    throw new Error("Invalid V2 meeting date.");
  }

  return text;
}

function normaliseStartTime(value: unknown): Date {
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) {
      throw new Error("Invalid V2 race start time.");
    }

    return value;
  }

  if (typeof value !== "string") {
    throw new Error("Missing V2 race start time.");
  }

  const text = value.trim();

  if (!/(Z|[+-]\d{2}(?::?\d{2})?)$/i.test(text)) {
    throw new Error(
      "V2 race start time has no explicit timezone."
    );
  }

  const normalised = text
    .replace(" ", "T")
    .replace(/([+-]\d{2})$/, "$1:00");

  const date = new Date(normalised);

  if (!Number.isFinite(date.getTime())) {
    throw new Error("Invalid V2 race start time.");
  }

  return date;
}

export async function resolvePuntingFormRaceSchedule(
  input: RaceScheduleInput,
  readRows: typeof v2Rows = v2Rows,
): Promise<RaceScheduleResult> {
  if (
    !Number.isSafeInteger(input.raceId) ||
    input.raceId <= 0 ||
    !Number.isSafeInteger(input.raceNumber) ||
    input.raceNumber <= 0 ||
    !/^\d{4}-\d{2}-\d{2}$/.test(input.meetingDate)
  ) {
    throw new Error("Invalid V1 race schedule input.");
  }

  const meetingUnmapped = input.pfMeetingId === null;
  const raceUnmapped = input.pfRaceId === null;

  if (meetingUnmapped && raceUnmapped) {
    return {
      status: "UNMAPPED",
      raceId: input.raceId,
      executionAuthorised: false,
    };
  }

  if (meetingUnmapped || raceUnmapped) {
    throw new Error(
      "Incomplete Punting Form race mapping."
    );
  }

  const pfMeetingId = positiveId(input.pfMeetingId);
  const pfRaceId = positiveId(input.pfRaceId);

  const meetings = await readRows("meetings", {
    select: "meeting_id,meeting_date",
    filters: {
      meeting_id: pfMeetingId,
    },
    limit: 2,
  });

  if (meetings.length !== 1) {
    throw new Error(
      "V2 meeting schedule identity unavailable."
    );
  }

  const meeting = meetings[0];

  if (
    positiveId(meeting.meeting_id) !== pfMeetingId ||
    normaliseMeetingDate(meeting.meeting_date) !==
      input.meetingDate
  ) {
    throw new Error("V2 meeting schedule mismatch.");
  }

  const races = await readRows("races", {
    select:
      "race_id,meeting_id,race_number,start_time_utc",
    filters: {
      race_id: pfRaceId,
      meeting_id: pfMeetingId,
    },
    limit: 2,
  });

  if (races.length !== 1) {
    throw new Error(
      "V2 race schedule identity unavailable."
    );
  }

  const race = races[0];

  if (
    positiveId(race.race_id) !== pfRaceId ||
    positiveId(race.meeting_id) !== pfMeetingId ||
    Number(race.race_number) !== input.raceNumber
  ) {
    throw new Error("V2 race schedule mismatch.");
  }

  const scheduledStart = normaliseStartTime(
    race.start_time_utc
  );

  if (perthDate(scheduledStart) !== input.meetingDate) {
    throw new Error(
      "V2 scheduled start date does not match V1."
    );
  }

  const checkedAt = new Date();

  return {
    status:
      checkedAt.getTime() < scheduledStart.getTime()
        ? "BEFORE_START"
        : "START_TIME_PASSED",

    raceId: input.raceId,
    pfMeetingId,
    pfRaceId,
    meetingDate: input.meetingDate,
    raceNumber: input.raceNumber,
    scheduledStartUtc: scheduledStart.toISOString(),
    checkedAtUtc: checkedAt.toISOString(),
    executionAuthorised: false,
  };
}
