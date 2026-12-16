import "server-only";

import { v2Rows } from "@/lib/v2-explorer";

type EvidenceRecord = Record<string, unknown>;

export type SmartPuntTrackCondition =
  | "Good"
  | "Soft"
  | "Heavy"
  | "Synthetic";

type ConditionEvidenceInput = {
  meetingId: number;
  meetingDate: string;
  pfMeetingId: number | string;
};

const MAX_EVIDENCE_AGE_MS = 60 * 60 * 1000;

function positiveId(value: unknown): string {
  const text = String(value ?? "").trim();

  if (!/^[1-9][0-9]*$/.test(text)) {
    throw new Error("Invalid condition identity.");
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
      throw new Error("Invalid condition timestamp.");
    }

    return value;
  }

  if (typeof value !== "string") {
    throw new Error("Missing condition timestamp.");
  }

  const text = value.trim();

  if (!/(Z|[+-]\d{2}(?::?\d{2})?)$/i.test(text)) {
    throw new Error(
      "Condition timestamp has no explicit timezone."
    );
  }

  const parsed = new Date(
    text
      .replace(" ", "T")
      .replace(/([+-]\d{2})$/, "$1:00")
  );

  if (!Number.isFinite(parsed.getTime())) {
    throw new Error("Invalid condition timestamp.");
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

function normaliseMeetingDate(
  value: unknown
): string {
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

export function isSmartPuntTrackCondition(
  value: unknown
): value is SmartPuntTrackCondition {
  return (
    value === "Good" ||
    value === "Soft" ||
    value === "Heavy" ||
    value === "Synthetic"
  );
}

function validateConditionRating(
  condition: SmartPuntTrackCondition,
  rating: unknown
): void {
  const text = String(rating ?? "");

  if (
    condition === "Good" &&
    !["3", "4"].includes(text)
  ) {
    throw new Error("Invalid Good track rating.");
  }

  if (
    condition === "Soft" &&
    !["5", "6", "7"].includes(text)
  ) {
    throw new Error("Invalid Soft track rating.");
  }

  if (
    condition === "Heavy" &&
    !["8", "9", "10"].includes(text)
  ) {
    throw new Error("Invalid Heavy track rating.");
  }

  // Synthetic surfaces do not require
  // a turf condition rating.
}

async function readLatestConditionSnapshot(
  readRows: typeof v2Rows
): Promise<EvidenceRecord> {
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
        endpoint: "conditions",
      },

      order: "saved_at_utc.desc,id.desc",
      limit: 1,
    }
  );

  if (snapshots.length !== 1) {
    throw new Error(
      "No condition evidence snapshot available."
    );
  }

  return snapshots[0];
}

export async function resolvePuntingFormConditionEvidence(
  input: ConditionEvidenceInput,
  readRows: typeof v2Rows = v2Rows
) {
  // Validate the supplied V1 meeting identity.

  if (
    !Number.isSafeInteger(input.meetingId) ||
    input.meetingId <= 0 ||
    !/^\d{4}-\d{2}-\d{2}$/.test(
      input.meetingDate
    )
  ) {
    throw new Error(
      "Invalid V1 condition evidence input."
    );
  }

  if (
    input.meetingDate !== perthDate(new Date())
  ) {
    throw new Error(
      "Historical or future condition maintenance is not authorised."
    );
  }

  const pfMeetingId = positiveId(
    input.pfMeetingId
  );

  // Independently verify the warehouse meeting.

  const meetings = await readRows("meetings", {
    select: "meeting_id,meeting_date",

    filters: {
      meeting_id: pfMeetingId,
    },

    limit: 2,
  });

  if (meetings.length !== 1) {
    throw new Error(
      "V2 condition meeting identity unavailable."
    );
  }

  const meeting = meetings[0];

  if (
    positiveId(meeting.meeting_id) !==
      pfMeetingId ||
    normaliseMeetingDate(meeting.meeting_date) !==
      input.meetingDate
  ) {
    throw new Error(
      "V2 condition meeting identity mismatch."
    );
  }

  // Retrieve the latest global condition snapshot.
  // Never fall back to older evidence.

  const snapshot =
    await readLatestConditionSnapshot(readRows);

  const snapshotId = positiveId(snapshot.id);

  if (
    snapshot.endpoint !== "conditions" ||
    snapshot.meeting_id !== null ||
    Number(snapshot.provider_status_code) !== 200 ||
    (
      snapshot.http_status !== null &&
      Number(snapshot.http_status) !== 200
    )
  ) {
    throw new Error(
      "Latest condition snapshot is not valid."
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
    evidenceAgeMs > MAX_EVIDENCE_AGE_MS ||
    perthDate(requestedAt) !== input.meetingDate ||
    perthDate(savedAt) !== input.meetingDate
  ) {
    throw new Error(
      "Condition evidence is stale or outside the eligible meeting date."
    );
  }

  // Validate the complete provider response.

  const raw = snapshot.raw_response;

  if (
    !isRecord(raw) ||
    String(raw.status) !== "0" ||
    String(raw.statusCode) !== "200" ||
    !Array.isArray(raw.payLoad)
  ) {
    throw new Error(
      "Invalid condition provider response."
    );
  }

  const payload: unknown[] = raw.payLoad;

  if (!payload.every(isRecord)) {
    throw new Error(
      "Malformed condition evidence records."
    );
  }

  // Require exactly one matching meeting.

  const matches = payload.filter(
    (record) =>
      isRecord(record) &&
      String(record.meetingId) === pfMeetingId
  );

  if (matches.length === 0) {
    throw new Error(
      "No condition evidence for this meeting."
    );
  }

  if (matches.length !== 1) {
    throw new Error(
      "Duplicate condition evidence requires review."
    );
  }

  const evidence = matches[0];

  if (!isRecord(evidence)) {
    throw new Error(
      "Invalid meeting condition evidence."
    );
  }

  if (
    String(evidence.meetingDate) !==
    `${input.meetingDate}T00:00:00`
  ) {
    throw new Error(
      "Condition evidence meeting date mismatch."
    );
  }

  // Abandonments are deliberately excluded.
  // They require their own maintenance process.

  if (evidence.abandonded !== false) {
    throw new Error(
      "Abandoned or unverified meeting requires review."
    );
  }

  const condition = evidence.trackCondition;

  if (!isSmartPuntTrackCondition(condition)) {
    throw new Error(
      "Unsupported or missing track condition."
    );
  }

  validateConditionRating(
    condition,
    evidence.trackConditionNumber
  );

  // Confirm that no newer snapshot has appeared
  // while this evidence was being validated.

  const latestRows = await readRows(
    "api_response_snapshots",
    {
      select: "id,saved_at_utc",

      filters: {
        endpoint: "conditions",
      },

      order: "saved_at_utc.desc,id.desc",
      limit: 1,
    }
  );

  if (
    latestRows.length !== 1 ||
    positiveId(latestRows[0].id) !== snapshotId ||
    parseTimestamp(
      latestRows[0].saved_at_utc
    ).getTime() !== savedAt.getTime()
  ) {
    throw new Error(
      "Latest condition evidence changed during verification."
    );
  }

  const finalNow = Date.now();

  if (
    finalNow < savedAt.getTime() ||
    finalNow - requestedAt.getTime() >
      MAX_EVIDENCE_AGE_MS ||
    perthDate(new Date(finalNow)) !==
      input.meetingDate
  ) {
    throw new Error(
      "Condition evidence eligibility changed."
    );
  }

  // Return verified evidence only.
  // No database mutations are authorised here.

  return {
    status:
      "CONDITION_EVIDENCE_VERIFIED" as const,

    meetingId: input.meetingId,
    meetingDate: input.meetingDate,

    pfMeetingId,

    trackCondition: condition,

    trackConditionNumber:
      evidence.trackConditionNumber ?? null,

    evidenceSnapshotId: snapshotId,

    evidenceCollectedAtUtc:
      requestedAt.toISOString(),

    evidenceSavedAtUtc:
      savedAt.toISOString(),

    providerEvidence: evidence,

    checkedAtUtc:
      new Date(finalNow).toISOString(),

    database_writes: 0,
    calculator_recalculations: 0,
    execution_authorised: false as const,
  };
}
