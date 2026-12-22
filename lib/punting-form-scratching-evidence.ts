import "server-only";

import { v2Rows } from "@/lib/v2-explorer";
import {
  resolvePuntingFormRaceSchedule,
} from "@/lib/punting-form-race-schedule";

type EvidenceRecord = Record<string, unknown>;

type ScratchingEvidenceInput = {
  raceId: number;
  meetingDate: string;
  raceNumber: number;
  runnerNumber: number;
  pfMeetingId: number | string;
  pfRaceId: number | string;
  pfRunnerId: number | string;
};

function positiveId(value: unknown): string {
  const text = String(value ?? "").trim();

  if (!/^[1-9][0-9]*$/.test(text)) {
    throw new Error("Invalid scratching identity.");
  }

  return text;
}

function isRecord(
  value: unknown
): value is EvidenceRecord {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

function parseTimestamp(value: unknown): Date {
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) {
      throw new Error("Invalid evidence timestamp.");
    }

    return value;
  }

  if (typeof value !== "string") {
    throw new Error("Missing evidence timestamp.");
  }

  const text = value.trim();

  if (!/(Z|[+-]\d{2}(?::?\d{2})?)$/i.test(text)) {
    throw new Error(
      "Evidence timestamp has no explicit timezone."
    );
  }

  const parsed = new Date(
    text
      .replace(" ", "T")
      .replace(/([+-]\d{2})$/, "$1:00")
  );

  if (!Number.isFinite(parsed.getTime())) {
    throw new Error("Invalid evidence timestamp.");
  }

  return parsed;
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

function providerDate(value: string): string {
  const [year, month, day] = value.split("-");

  return `${day}-${month}-${year}`;
}

export async function resolvePuntingFormScratchingEvidence(
  input: ScratchingEvidenceInput,
  readRows: typeof v2Rows = v2Rows,
) {
  if (
    !Number.isSafeInteger(input.raceId) ||
    input.raceId <= 0 ||
    !Number.isSafeInteger(input.raceNumber) ||
    input.raceNumber <= 0 ||
    !Number.isSafeInteger(input.runnerNumber) ||
    input.runnerNumber <= 0 ||
    !/^\d{4}-\d{2}-\d{2}$/.test(input.meetingDate)
  ) {
    throw new Error(
      "Invalid V1 scratching evidence input."
    );
  }

  if (input.meetingDate !== perthDate(new Date())) {
    throw new Error(
      "Historical or future scratching is not authorised."
    );
  }

  const pfMeetingId = positiveId(input.pfMeetingId);
  const pfRaceId = positiveId(input.pfRaceId);
  const pfRunnerId = positiveId(input.pfRunnerId);

  // Independently verify the warehouse race schedule.

  const schedule =
    await resolvePuntingFormRaceSchedule(
      {
        raceId: input.raceId,
        meetingDate: input.meetingDate,
        raceNumber: input.raceNumber,
        pfMeetingId,
        pfRaceId,
      },
      readRows,
    );

  if (schedule.status !== "BEFORE_START") {
    throw new Error(
      "Scratching race schedule is not eligible."
    );
  }

  const scheduledStart = Date.parse(
    schedule.scheduledStartUtc
  );

  // Independently verify the warehouse runner identity.

  const runners = await readRows("runners", {
    select: "race_id,runner_id,tab_number",
    filters: {
      race_id: pfRaceId,
      runner_id: pfRunnerId,
    },
    limit: 2,
  });

  if (runners.length !== 1) {
    throw new Error(
      "V2 scratching runner identity unavailable."
    );
  }

  const runner = runners[0];

  if (
    positiveId(runner.race_id) !== pfRaceId ||
    positiveId(runner.runner_id) !== pfRunnerId ||
    Number(runner.tab_number) !== input.runnerNumber
  ) {
    throw new Error(
      "V2 scratching runner identity mismatch."
    );
  }

  // Retrieve only the latest scratching snapshot.
  // Never fall back to an older successful snapshot.

  const snapshots = await readRows(
    "api_response_snapshots",
    {
      select: [
        "id",
        "endpoint",
        "meeting_id",
        "request_started_utc",
        "saved_at_utc",
        "http_status",
        "provider_status_code",
        "raw_response",
      ].join(","),

      filters: {
        endpoint: "scratchings",
      },

      order: "saved_at_utc.desc,id.desc",
      limit: 1,
    }
  );

  if (snapshots.length !== 1) {
    throw new Error(
      "No scratching evidence snapshot available."
    );
  }

  const snapshot = snapshots[0];

  const snapshotId = positiveId(snapshot.id);

  if (
    snapshot.endpoint !== "scratchings" ||
    snapshot.meeting_id !== null ||
    Number(snapshot.provider_status_code) !== 200 ||
    (
      snapshot.http_status !== null &&
      Number(snapshot.http_status) !== 200
    )
  ) {
    throw new Error(
      "Latest scratching snapshot is not valid."
    );
  }

  const requestedAt = parseTimestamp(
    snapshot.request_started_utc
  );

  const savedAt = parseTimestamp(
    snapshot.saved_at_utc
  );

  const now = Date.now();

  const evidenceAgeMs =
    now - requestedAt.getTime();

  if (
    requestedAt.getTime() > savedAt.getTime() ||
    savedAt.getTime() > now ||
    evidenceAgeMs < 0 ||
    evidenceAgeMs > 60 * 60 * 1000 ||
    perthDate(requestedAt) !== input.meetingDate ||
    perthDate(savedAt) !== input.meetingDate ||
    savedAt.getTime() >= scheduledStart ||
    now >= scheduledStart
  ) {
    throw new Error(
      "Scratching evidence is stale or outside the eligible race window."
    );
  }

  const raw = snapshot.raw_response;

  if (
    !isRecord(raw) ||
    String(raw.status) !== "0" ||
    String(raw.statusCode) !== "200" ||
    !Array.isArray(raw.payLoad)
  ) {
    throw new Error(
      "Invalid scratching provider response."
    );
  }

  const payload: unknown[] = raw.payLoad;

  if (!payload.every(isRecord)) {
    throw new Error(
      "Malformed scratching evidence records."
    );
  }

  const matches = payload.filter(
    (record) =>
      isRecord(record) &&
      (
        (
          String(record.raceId) === pfRaceId &&
          String(record.runnerId) === pfRunnerId
        ) ||
        (
          String(record.meetingId) === pfMeetingId &&
          String(record.raceNo) ===
            String(input.raceNumber) &&
          String(record.tabNo) ===
            String(input.runnerNumber)
        )
      )
  );

  if (matches.length === 0) {
    throw new Error(
      "No positive scratching evidence for this runner."
    );
  }

  if (matches.length !== 1) {
    throw new Error(
      "Duplicate scratching evidence requires review."
    );
  }

  const evidence = matches[0];

  if (
    !isRecord(evidence) ||
    String(evidence.meetingId) !== pfMeetingId ||
    String(evidence.meetingDate) !==
      providerDate(input.meetingDate) ||
    String(evidence.raceNo) !==
      String(input.raceNumber) ||
    String(evidence.tabNo) !==
      String(input.runnerNumber)
  ) {
    throw new Error(
      "Scratching evidence number or date mismatch."
    );
  }

  const exactIdentity =
    String(evidence.raceId) === pfRaceId &&
    String(evidence.runnerId) === pfRunnerId;

  const zeroIdentity =
    String(evidence.raceId) === "0" &&
    String(evidence.runnerId) === "0";

  if (!exactIdentity && !zeroIdentity) {
    throw new Error(
      "Scratching provider identity mismatch."
    );
  }

  // Resolve the alternative provider identity independently
  // against the warehouse race number and TAB number.
  // Never replace the original provider evidence.

  if (zeroIdentity) {
    const [matchedRaces, matchedRunners] =
      await Promise.all([
        readRows("races", {
          select: "race_id,meeting_id,race_number",
          filters: {
            meeting_id: pfMeetingId,
            race_number: String(input.raceNumber),
          },
          limit: 2,
        }),
        readRows("runners", {
          select: "race_id,runner_id,tab_number",
          filters: {
            race_id: pfRaceId,
            tab_number: String(input.runnerNumber),
          },
          limit: 2,
        }),
      ]);

    if (
      matchedRaces.length !== 1 ||
      matchedRunners.length !== 1
    ) {
      throw new Error(
        "Ambiguous or missing zero-ID scratching identity."
      );
    }

    const matchedRace = matchedRaces[0];
    const matchedRunner = matchedRunners[0];

    if (
      positiveId(matchedRace.meeting_id) !== pfMeetingId ||
      positiveId(matchedRace.race_id) !== pfRaceId ||
      String(matchedRace.race_number) !==
        String(input.raceNumber) ||
      positiveId(matchedRunner.race_id) !== pfRaceId ||
      positiveId(matchedRunner.runner_id) !== pfRunnerId ||
      String(matchedRunner.tab_number) !==
        String(input.runnerNumber)
    ) {
      throw new Error(
        "Zero-ID scratching warehouse identity mismatch."
      );
    }
  }
  // Recheck the schedule immediately before returning.

  const finalSchedule =
    await resolvePuntingFormRaceSchedule({
      raceId: input.raceId,
      meetingDate: input.meetingDate,
      raceNumber: input.raceNumber,
      pfMeetingId,
      pfRaceId,
    });

  if (
    finalSchedule.status !== "BEFORE_START" ||
    finalSchedule.scheduledStartUtc !==
      schedule.scheduledStartUtc ||
    Date.now() >= scheduledStart ||
    Date.now() - requestedAt.getTime() >
      60 * 60 * 1000
  ) {
    throw new Error(
      "Race schedule or evidence eligibility changed."
    );
  }

  return {
    status: "SCRATCHING_EVIDENCE_VERIFIED" as const,

    raceId: input.raceId,
    meetingDate: input.meetingDate,
    raceNumber: input.raceNumber,
    runnerNumber: input.runnerNumber,

    pfMeetingId,
    pfRaceId,
    pfRunnerId,

    evidenceSnapshotId: snapshotId,

    evidenceCollectedAtUtc:
      requestedAt.toISOString(),

    evidenceSavedAtUtc:
      savedAt.toISOString(),

    scheduledStartUtc:
      finalSchedule.scheduledStartUtc,

    providerEvidence: evidence,

    checkedAtUtc: new Date().toISOString(),

    database_writes: 0,
    calculator_recalculations: 0,
    execution_authorised: false as const,
  };
}
