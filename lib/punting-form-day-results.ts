"use server";

import { createHash } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { getCurrentProfile } from "@/lib/auth";
import { v2Rows } from "@/lib/v2-explorer";
import { settleRaceRunnersAction } from "@/lib/actions";

type Row = Record<string, any>;
type Database = Awaited<ReturnType<typeof adminDatabase>>;

type ResultRow = {
  id: number;
  tab: number;
  name: string;
  position: number | null;
  sp: number | null;
};

type Preview = {
  meetingId: number;
  meeting: string;
  raceId: number;
  raceNumber: number;
  status: "READY" | "REVIEW" | "SKIPPED";
  reason: string;
  start?: string;
  fingerprint?: string;
  placeTerms?: string;
  rows?: ResultRow[];
  fieldGuard?: string;
};
type PreparedRace = Preview & {
  start: string;
  fingerprint: string;
  placeTerms: string;
  rows: ResultRow[];
  fieldGuard: string;
  nonstarterIds: number[];
  resultGuard: string;
};
function check(
  value: unknown,
  message: string
): asserts value {
  if (!value) throw new Error(message);
}

function errorText(error: unknown) {
  return error instanceof Error
    ? error.message
    : "Unexpected error";
}

function id(value: unknown): number {
  check(
    typeof value === "number" ||
      typeof value === "string",
    "Missing identity"
  );

  check(
    /^[1-9][0-9]*$/.test(String(value)),
    "Invalid identity"
  );

  const n = Number(value);

  check(
    Number.isSafeInteger(n),
    "Invalid numeric identity"
  );

  return n;
}

function perthDate(value = new Date()) {
  const parts = new Intl.DateTimeFormat("en-AU", {
    timeZone: "Australia/Perth",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(value);

  const part = (type: string) =>
    parts.find((p) => p.type === type)?.value;

  return (
    part("year") +
    "-" +
    part("month") +
    "-" +
    part("day")
  );
}

function approvedDate(date: string) {
  check(
    typeof date === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(date) &&
      !date.startsWith("0000-"),
    "Invalid racing date."
  );

  const parsed = new Date(
    date + "T00:00:00Z"
  );

  check(
    Number.isFinite(parsed.getTime()) &&
      parsed.toISOString().slice(0, 10) === date,
    "Invalid racing date."
  );

  check(
    date <= perthDate(),
    "Future racing dates cannot be settled."
  );
}

function time(value: unknown): number {
  if (value instanceof Date) {
    check(
      Number.isFinite(value.getTime()),
      "Invalid timestamp"
    );

    return value.getTime();
  }

  check(
    typeof value === "string" &&
      /(Z|[+-]\d{2}(?::?\d{2})?)$/i.test(value),
    "Missing explicit UTC timestamp"
  );

  const ms = Date.parse(
    value
      .replace(" ", "T")
      .replace(/([+-]\d{2})$/, "$1:00")
  );

  check(Number.isFinite(ms), "Invalid timestamp");

  return ms;
}

function name(value: unknown) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/\s+\(em[0-9]+\)\s*$/i, "")
    .replace(/\s+\(([a-z]{2,3})\)\s*$/i, "")
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function one(rows: Row[], message: string): Row {
  check(rows.length === 1, message);
  return rows[0];
}

async function read(
  query: PromiseLike<{
    data: unknown;
    error: { message: string } | null;
  }>
): Promise<Row[]> {
  const result = await query;

  check(
    !result.error && Array.isArray(result.data),
    result.error?.message || "Database lookup failed"
  );

  check(
    result.data.length < 1000,
    "Database lookup may be truncated"
  );

  return result.data as Row[];
}

async function adminDatabase() {
  const profile = await getCurrentProfile();

  check(
    profile &&
      profile.status === "active" &&
      ["admin", "staff_admin"].includes(profile.role),
    "Unauthorised"
  );

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;

  check(url && key, "V1 service configuration unavailable");

  return createClient(url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
}

async function meetingAndRaces(
  db: Database,
  meetingId: number,
  date: string
) {
  approvedDate(date);

  const meeting = one(
    await read(
      db
        .from("meetings")
        .select("*")
        .eq("id", id(meetingId))
        .eq("meeting_date", date)
    ),
    "Meeting unavailable"
  );

  const races = await read(
    db
      .from("races")
      .select("*")
      .eq("meeting_id", meetingId)
      .order("race_number")
  );

  return { meeting, races };
}

async function evidenceForMeeting(
  db: Database,
  meeting: Row
) {
  const map = one(
    await read(
      db
        .from("pf_meeting_map")
        .select("pf_meeting_id,smartpunt_meeting_id")
        .eq("smartpunt_meeting_id", meeting.id)
    ),
    "Missing or duplicate meeting mapping"
  );

  const pfMeetingId = id(map.pf_meeting_id);

  const providerMeeting = one(
    await v2Rows("meetings", {
select: "meeting_id,meeting_date,track_name",
      filters: {
        meeting_id: String(pfMeetingId),
      },
      limit: 2,
    }),
    "Provider meeting unavailable"
  );

  const providerDate =
    providerMeeting.meeting_date instanceof Date
      ? providerMeeting.meeting_date
          .toISOString()
          .slice(0, 10)
      : String(providerMeeting.meeting_date);

  check(
    id(providerMeeting.meeting_id) === pfMeetingId &&
      providerDate === meeting.meeting_date,
    "Provider meeting identity changed"
  );

  const snapshots = await v2Rows(
    "api_response_snapshots",
    {
      select:
        "id,collection_run_id,meeting_id,request_started_utc,saved_at_utc,provider_status_code,raw_response",

      filters: {
        endpoint: "results",
        meeting_id: String(pfMeetingId),
      },

      order: "request_started_utc.desc,id.desc",
      limit: 2,
    }
  );

  check(
    snapshots.length === 2,
    "Two results observations required"
  );

  check(
    id(snapshots[0].collection_run_id) !==
      id(snapshots[1].collection_run_id) &&
      time(snapshots[0].request_started_utc) >
        time(snapshots[1].request_started_utc),
    "Independent observations required"
  );

  let scratchingEvidence: Promise<Row[]> | undefined;

  return {
    pfMeetingId,
    snapshots,
    providerTrack: String(providerMeeting.track_name),
    getScratchings: () =>
      scratchingEvidence ??= readResultScratchings(providerDate),
  };
}

function hasProviderError(value: unknown) {
  if (
    value === null ||
    value === undefined ||
    value === false ||
    value === ""
  ) {
    return false;
  }

  if (Array.isArray(value)) {
    return value.length > 0;
  }

  if (typeof value === "object") {
    return Object.keys(value).length > 0;
  }

  return true;
}
// Read stored scratching evidence only for races with explicit
// zero-position entries. Historical dates use their own snapshots.
async function readResultScratchings(date: string): Promise<Row[]> {
  const pageSize = 100;

  for (let offset = 0; ; offset += pageSize) {
    const index = await v2Rows("api_response_snapshots", {
      select: "id,saved_at_utc",
      filters: { endpoint: "scratchings" },
      order: "saved_at_utc.desc,id.desc",
      limit: pageSize,
      offset,
    });

    for (const item of index) {
      const day = perthDate(
        new Date(time(item.saved_at_utc))
      );

      if (day > date) continue;

      check(
        day === date,
        "No scratching evidence for racing date"
      );

      const snapshot = one(
        await v2Rows("api_response_snapshots", {
          select:
            "id,endpoint,meeting_id,request_started_utc,saved_at_utc,provider_status_code,raw_response",
          filters: {
            endpoint: "scratchings",
            id: String(id(item.id)),
          },
          limit: 2,
        }),
        "Scratching snapshot unavailable"
      );

      const raw = snapshot.raw_response;
      const requested = time(snapshot.request_started_utc);
      const saved = time(snapshot.saved_at_utc);

      check(
        id(snapshot.id) === id(item.id) &&
          snapshot.endpoint === "scratchings" &&
          snapshot.meeting_id === null &&
          Number(snapshot.provider_status_code) === 200 &&
          requested <= saved &&
          saved <= Date.now() &&
          perthDate(new Date(requested)) === date &&
          perthDate(new Date(saved)) === date &&
          raw &&
          Number(raw.statusCode) === 200 &&
          !hasProviderError(raw.error) &&
          !hasProviderError(raw.errors) &&
          Array.isArray(raw.payLoad) &&
          raw.payLoad.every(
            (r: unknown) =>
              r !== null &&
              typeof r === "object" &&
              !Array.isArray(r)
          ),
        "Invalid scratching evidence"
      );

      return raw.payLoad;
    }

    if (index.length < pageSize) break;
  }

  throw new Error("No scratching evidence for racing date");
}

function verifyZeroPositionScratching(
  scratchings: Row[],
  date: string,
  track: string,
  pfMeetingId: number,
  pfRaceId: number,
  raceNumber: number,
  runner: {
    pfRunnerId: number;
    tab: number;
    name: string;
  }
) {
  const evidence = one(
    scratchings.filter(
      (r) =>
        (
          String(r.meetingId) === String(pfMeetingId) &&
          String(r.raceNo) === String(raceNumber) &&
          String(r.tabNo) === String(runner.tab)
        ) ||
        (
          String(r.raceId) === String(pfRaceId) &&
          String(r.runnerId) === String(runner.pfRunnerId)
        )
    ),
    `Zero-position runner ${runner.tab}: missing or duplicate scratching evidence`
  );

  const exactIds =
    String(evidence.raceId) === String(pfRaceId) &&
    String(evidence.runnerId) === String(runner.pfRunnerId);

  const zeroIds =
    String(evidence.raceId) === "0" &&
    String(evidence.runnerId) === "0";

  check(
    String(evidence.meetingId) === String(pfMeetingId) &&
      evidence.track === track &&
      String(evidence.meetingDate) ===
        date.split("-").reverse().join("-") &&
      String(evidence.raceNo) === String(raceNumber) &&
      String(evidence.tabNo) === String(runner.tab) &&
      (exactIds || zeroIds),
    `Zero-position runner ${runner.tab}: scratching identity mismatch`
  );
}
function readResult(
  snapshot: Row,
  pfMeetingId: number,
  pfRaceId: number,
  raceNumber: number,
  start: number
) {
  const raw = snapshot.raw_response;

  check(
    id(snapshot.meeting_id) === pfMeetingId &&
      Number(snapshot.provider_status_code) === 200 &&
      raw &&
      Number(raw.statusCode) === 200 &&
      !hasProviderError(raw.error) &&
      !hasProviderError(raw.errors),
    "Provider response unsuccessful or invalid"
  );

  check(
    time(snapshot.request_started_utc) > start &&
      time(snapshot.saved_at_utc) >=
        time(snapshot.request_started_utc),
    "Results observation predates race"
  );

  check(
    Array.isArray(raw.payLoad) &&
      raw.payLoad.length === 1,
    "Invalid results meeting coverage"
  );

  const meeting = raw.payLoad[0];

  check(
    meeting &&
      id(meeting.meetingId) === pfMeetingId &&
      Array.isArray(meeting.raceResults),
    "Results meeting mismatch"
  );

  const race = one(
    meeting.raceResults.filter(
      (r: Row) =>
        r && String(r.raceId) === String(pfRaceId)
    ),
    "Missing or duplicate results race"
  );

  check(
    id(race.raceNumber) === raceNumber,
    "Results race number mismatch"
  );

  const officialTime = String(
    race.officialRaceTime ?? ""
  ).trim();

  check(
    officialTime &&
      !/^00:00:00(?:\.0+)?$/.test(officialTime),
    "Missing official race time"
  );

  check(
    Array.isArray(race.runners) &&
      race.runners.length >= 2 &&
      race.runners.length < 99,
    "Invalid results field"
  );

  const parsed = race.runners
    .map((r: Row) => {
      check(
        r && typeof r === "object",
        "Invalid result runner"
      );

      const position =
        r.position === 0 || r.position === "0"
          ? 0
          : id(r.position);

      const identity = {
        pfRunnerId: id(r.runnerId),
        tab: id(r.tabNo),
        name: name(r.runner),
      };

      check(
        identity.name,
        "Missing result horse name"
      );

      // An explicit zero is a possible non-starter,
      // not a result. Its identity and scratching
      // evidence are checked later.
      if (position === 0) {
        return {
          ...identity,
          position,
          sp: null,
          margin: null,
        };
      }

      const price = String(r.price ?? "");

      const validPrice =
        /^[0-9]+(?:\.[0-9]+)?$/.test(price) &&
        Number.isFinite(Number(price)) &&
        Number(price) > 1;

      const dnfWithoutPrice =
        position === 99 &&
        /^0+(?:\.0+)?$/.test(price);

      check(
        validPrice || dnfWithoutPrice,
        "Invalid or missing starting price"
      );

      return {
        ...identity,
        position,
        sp: dnfWithoutPrice ? null : Number(price),
        margin: r.margin ?? null,
      };
    })
    .sort(
      (a: Row, b: Row) =>
        a.pfRunnerId - b.pfRunnerId
    ) as Array<{
      pfRunnerId: number;
      tab: number;
      name: string;
      position: number;
      sp: number | null;
      margin: unknown;
    }>;

  check(
    new Set(parsed.map((r) => r.pfRunnerId)).size ===
      parsed.length &&
      new Set(parsed.map((r) => r.tab)).size ===
        parsed.length,
    "Duplicate runner identity: manual review required"
  );

  const nonstarters = parsed
    .filter((r) => r.position === 0)
    .map(({ pfRunnerId, tab, name }) => ({
      pfRunnerId,
      tab,
      name,
    }));

  const rows = parsed.filter(
    (r) => r.position !== 0
  );

  check(
    rows.length >= 2 &&
      rows.every(
        (r) =>
          r.position === 99 ||
          r.position <= rows.length
      ),
    "Invalid results field or non-standard finishing position"
  );

  const finishers = rows
    .filter((r) => r.position !== 99)
    .sort((a, b) => a.position - b.position);

  check(
    finishers.length > 0 &&
      finishers.every(
        (runner, index) =>
          runner.position === index + 1 ||
          (
            index > 0 &&
            runner.position ===
              finishers[index - 1].position
          )
      ),
    "Invalid finishing order: manual review required"
  );

  return { officialTime, rows, nonstarters };
}

async function predictionRows(
  db: Database,
  raceId: number
) {
  const calculator = await read(
    db
      .from("calculator_predictions")
      .select("*")
      .eq("race_id", raceId)
      .order("runner_id")
  );

  const power = await read(
    db
      .from("power_rating_predictions")
      .select("*")
      .eq("race_id", raceId)
      .order("runner_id")
  );

  return { calculator, power };
}

function validatePredictions(
  predictions: Row[],
  field: Row[]
) {
  check(
    new Set(
      predictions.map((p) => id(p.runner_id))
    ).size === predictions.length,
    "Duplicate predictions"
  );

  for (const p of predictions) {
    const r = one(
      field.filter(
        (r) => id(r.id) === id(p.runner_id)
      ),
      "Unknown prediction runner"
    );

    check(
      id(r.horse_id) === id(p.horse_id),
      "Prediction horse mismatch"
    );

    check(
      p.settled_at === null &&
        p.finishing_position === null &&
        p.won !== true &&
        p.placed !== true,
      "Existing prediction results"
    );
  }

  check(
    field
      .filter((r) => r.scratched === false)
      .every((r) =>
        predictions.some(
          (p) => id(p.runner_id) === id(r.id)
        )
      ),
    "Active runner prediction missing"
  );
}

async function prepareRace(
  db: Database,
  meeting: Row,
  race: Row,
  evidence: Awaited<
    ReturnType<typeof evidenceForMeeting>
  >
): Promise<PreparedRace> {
  const raceId = id(race.id);
  const raceNumber = id(race.race_number);

  check(
    race.status === "published" &&
      race.abandoned_at === null &&
      meeting.abandoned_at === null &&
      meeting.calculator_released_at !== null,
    "Race is not eligible for bulk settlement"
  );

  const maintenance = await db.rpc(
    "smartpunt_check_manual_maintenance",
    {
      p_race_id: raceId,
      p_meeting_id: null,
    }
  );

  const state = maintenance.data as Row | null;

  check(
    !maintenance.error &&
      state?.status === "CHECKED" &&
      Number(state.race_id) === raceId &&
      state.meeting_id === null &&
      state.pending_maintenance === false &&
      state.database_writes === 0 &&
      state.calculator_recalculations === 0,
    "Outstanding or unverifiable maintenance"
  );

  const map = one(
    await read(
      db
        .from("pf_race_map")
        .select(
          "pf_race_id,pf_meeting_id,smartpunt_race_id"
        )
        .eq("smartpunt_race_id", raceId)
    ),
    "Race mapping missing or duplicated"
  );

  const pfRaceId = id(map.pf_race_id);

  check(
    id(map.pf_meeting_id) === evidence.pfMeetingId,
    "Race meeting mapping mismatch"
  );

  const schedule = one(
    await v2Rows("races", {
      select:
        "race_id,meeting_id,race_number,start_time_utc",
      filters: {
        race_number: String(raceNumber),
        meeting_id: String(evidence.pfMeetingId),
      },
      limit: 2,
    }),
    "Provider race unavailable"
  );

  check(
    id(schedule.race_id) === pfRaceId &&
      id(schedule.meeting_id) === evidence.pfMeetingId &&
      id(schedule.race_number) === raceNumber,
    "Provider race mismatch"
  );

  const start = time(schedule.start_time_utc);

  check(
    start < Date.now() &&
      perthDate(new Date(start)) ===
        meeting.meeting_date,
    "Race has not started or date mismatch"
  );

  const latest = readResult(
    evidence.snapshots[0],
    evidence.pfMeetingId,
    pfRaceId,
    raceNumber,
    start
  );

  const previous = readResult(
    evidence.snapshots[1],
    evidence.pfMeetingId,
    pfRaceId,
    raceNumber,
    start
  );

  check(
    latest.officialTime === previous.officialTime &&
      JSON.stringify(latest.rows) ===
        JSON.stringify(previous.rows),
    "Results observations differ"
  );

  // Some observations include scratched horses as
  // position 0, while others omit them entirely.
  // Validate every explicit zero.

  const nonstarters = [
    ...new Map(
      [
        ...latest.nonstarters,
        ...previous.nonstarters,
      ].map(
        (r) => [JSON.stringify(r), r] as const
      )
    ).values(),
  ].sort(
    (a, b) =>
      a.pfRunnerId - b.pfRunnerId ||
      a.tab - b.tab ||
      a.name.localeCompare(b.name)
  );

  const official = {
    officialTime: latest.officialTime,
    rows: latest.rows,
    nonstarters,
  };

  const field = await read(
    db
      .from("race_runners")
      .select(
        "id,horse_id,runner_number,scratched,finishing_position,starting_price,settled_at,won,placed,updated_at"
      )
      .eq("race_id", raceId)
      .order("id")
  );

  check(
    field.length >= 2 &&
      field.length < 100 &&
      field.every(
        (r) =>
          typeof r.scratched === "boolean" &&
          r.finishing_position === null &&
          r.starting_price === null &&
          r.settled_at === null &&
          r.won !== true &&
          r.placed !== true
      ),
    "Existing results or invalid V1 field"
  );

  check(
    new Set(
      field.map((r) => id(r.runner_number))
    ).size === field.length,
    "Duplicate V1 TAB numbers"
  );

  const placeTerms =
    latest.rows.length <= 4
      ? "win_only"
      : latest.rows.length <= 7
        ? "top_2"
        : "top_3";

  const nonstarterIds: number[] = [];
// Identify genuine dead heats, excluding non-finishers.

const positionCounts = new Map<number, number>();

for (const runner of latest.rows) {
  if (runner.position === 99) continue;

  positionCounts.set(
    runner.position,
    (positionCounts.get(runner.position) ?? 0) + 1
  );
}

const hasDeadHeat = [...positionCounts.values()]
  .some((count) => count > 1);

const placeLimit =
  placeTerms === "win_only"
    ? 1
    : placeTerms === "top_2"
      ? 2
      : 3;

// A shared win or a dead heat crossing the final paid
// place can require adjusted returns.

const payoutDeadHeat = [...positionCounts.entries()]
  .some(
    ([position, count]) =>
      count > 1 &&
      (
        position === 1 ||
        (
          position <= placeLimit &&
          position + count - 1 > placeLimit
        )
      )
  );

// Protect recorded returns until dead-heat payout
// calculations have been independently verified.

if (payoutDeadHeat) {
  const linkedRecords = await Promise.all([
    read(
      db
        .from("smartpunt_calculator_tips")
        .select("id")
        .eq("race_id", raceId)
        .limit(1)
    ),
    read(
      db
        .from("suggested_tips")
        .select("id")
        .eq("race_id", raceId)
        .limit(1)
    ),
    read(
      db
        .from("maverick_exotic_tips")
        .select("id")
        .eq("race_id", raceId)
        .limit(1)
    ),
    read(
      db
        .from("user_bets")
        .select("id")
        .eq("race_id", raceId)
        .limit(1)
    ),
    read(
      db
        .from("fortune_five_legs")
        .select("id")
        .eq("race_id", raceId)
        .limit(1)
    ),
  ]);

  check(
    linkedRecords.every(
      (records) => records.length === 0
    ),
    "Dead heat affects recorded returns — payout review required"
  );
}

  const mappings = await read(
    db
      .from("pf_runner_map")
      .select(
        "pf_race_id,pf_runner_id,smartpunt_runner_id,smartpunt_horse_id"
      )
      .eq("pf_race_id", pfRaceId)
  );

  const horses = await read(
    db
      .from("horses")
      .select("id,horse_name")
      .in(
        "id",
        field.map((r) => id(r.horse_id))
      )
  );

  const providerField = await v2Rows("runners", {
    select:
      "race_id,runner_id,horse_name,tab_number",
    filters: {
      race_id: String(pfRaceId),
    },
    limit: 100,
  });

  check(
    providerField.length < 100,
    "Provider field may be truncated"
  );

  const used = new Set<number>();

  const rows: ResultRow[] = field.map((r) => {
    const runnerId = id(r.id);

    const runnerMap = one(
      mappings.filter(
        (m) => id(m.smartpunt_runner_id) === runnerId
      ),
      "Missing or duplicate runner mapping"
    );

    check(
      id(runnerMap.smartpunt_horse_id) ===
        id(r.horse_id),
      "Runner horse mapping mismatch"
    );

    const pfRunner = id(runnerMap.pf_runner_id);

    check(
      !used.has(pfRunner),
      "Duplicate mapped provider runner"
    );

    used.add(pfRunner);

    const horse = one(
      horses.filter(
        (h) => id(h.id) === id(r.horse_id)
      ),
      "Horse unavailable"
    );

    const providerRunner = one(
      providerField.filter(
        (p) => id(p.runner_id) === pfRunner
      ),
      "Provider field identity unavailable"
    );

    const tab = id(r.runner_number);

    check(
      id(providerRunner.race_id) === pfRaceId &&
        id(providerRunner.tab_number) === tab &&
        name(horse.horse_name) &&
        name(providerRunner.horse_name) ===
          name(horse.horse_name),
      "Provider field identity mismatch"
    );

    const result = latest.rows.find(
      (p) => p.pfRunnerId === pfRunner
    );

    check(
      !(r.scratched && result),
      "Scratched runner appears in results"
    );

    if (!result) {
      if (!r.scratched) {
        nonstarterIds.push(runnerId);
      }

      return {
        id: runnerId,
        tab,
        name: String(horse.horse_name),
        position: null,
        sp: null,
      };
    }

    check(
      result &&
        result.tab === tab &&
        result.name === name(horse.horse_name),
      "Result runner identity mismatch"
    );

    return {
      id: runnerId,
      tab,
      name: String(horse.horse_name),
      position: result.position,
      sp: result.sp,
    };
  });

  check(
    latest.rows.every((r) => used.has(r.pfRunnerId)) &&
      rows.filter((r) => r.position !== null).length ===
        latest.rows.length,
    "Official starter missing from mapped V1 field"
  );

  if (official.nonstarters.length > 0) {
    const scratchings =
      await evidence.getScratchings();

    for (const zero of official.nonstarters) {
      const providerRunner = one(
        providerField.filter(
          (p) =>
            String(p.tab_number) ===
            String(zero.tab)
        ),
        "Zero-position runner: ambiguous provider TAB number"
      );

      check(
        used.has(zero.pfRunnerId) &&
          id(providerRunner.race_id) === pfRaceId &&
          id(providerRunner.runner_id) ===
            zero.pfRunnerId &&
          name(providerRunner.horse_name) ===
            zero.name &&
          !latest.rows.some(
            (r) => r.pfRunnerId === zero.pfRunnerId
          ),
        "Zero-position runner identity mismatch"
      );

      verifyZeroPositionScratching(
        scratchings,
        meeting.meeting_date,
        evidence.providerTrack,
        evidence.pfMeetingId,
        pfRaceId,
        raceNumber,
        zero
      );
    }
  }

  check(
    nonstarterIds.length > 0 ||
      race.place_terms === placeTerms,
    "Place terms require review"
  );

  // Protect exotic settlements involving a newly
  // identified non-starter.
  if (nonstarterIds.length > 0) {
    const exotics = await read(
      db
        .from("maverick_exotic_tips")
        .select("id,selections")
        .eq("race_id", raceId)
        .eq("status", "active")
    );

    check(
      exotics.every((tip) =>
        Array.isArray(tip.selections) &&
        tip.selections.every((selection: Row) =>
          !nonstarterIds.includes(
            id(selection.race_runner_id)
          )
        )
      ),
      "Confirmed non-starter affects an active exotic — payout review required"
    );
  }

  const correctedField: Row[] = field.map((r) => ({
    ...r,
    scratched:
      r.scratched ||
      nonstarterIds.includes(id(r.id)),
  }));

  const predictions = await predictionRows(db, raceId);

  validatePredictions(
    predictions.calculator,
    correctedField
  );

  validatePredictions(
    predictions.power,
    correctedField
  );

  // This fingerprint must remain unchanged after
  // the authorised scratching correction.
  const resultGuard = createHash("sha256")
    .update(JSON.stringify({
      meeting: [
        meeting.id,
        meeting.meeting_date,
        meeting.meeting_name,
        meeting.track_condition,
        meeting.calculator_released_at,
      ],
      race: [
        raceId,
        raceNumber,
        race.distance_m,
        race.track_condition,
        placeTerms,
      ],
      pfMeetingId: evidence.pfMeetingId,
      pfRaceId,
      start,
      official,
      mappedProviderIds: [...used],
      field: correctedField.map(
        ({ updated_at, ...runner }) => runner
      ),
      rows,
      predictions,
    }))
    .digest("hex");

  // Protect races with non-top-three place terms
  // from the existing orphan-bet settlement fallback.

  if (placeTerms !== "top_3") {
    const orphaned = await read(
      db
        .from("user_bets")
        .select("id")
        .eq("race_id", raceId)
        .is("race_runner_id", null)
        .is("settled_at", null)
        .limit(1)
    );

    check(
      orphaned.length === 0,
      "Unlinked subscriber bets require manual review"
    );
  }

  const fieldGuard = JSON.stringify({
    race: [
      raceId,
      id(race.meeting_id),
      race.updated_at,
      race.place_terms,
    ],

    runners: field.map((r) => [
      id(r.id),
      id(r.horse_id),
      id(r.runner_number),
      r.scratched,
      r.updated_at,
    ]),
  });

  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        meeting: [
          meeting.id,
          meeting.meeting_date,
          meeting.meeting_name,
          meeting.track_condition,
          meeting.calculator_released_at,
        ],

        race: [
          raceId,
          raceNumber,
          race.updated_at,
          race.distance_m,
          race.track_condition,
          placeTerms,
        ],

        pfMeetingId: evidence.pfMeetingId,
        pfRaceId,
        start,

        snapshots: evidence.snapshots.map(
          (s) => id(s.id)
        ),

        result: official,
        field,
        rows,
        predictions,
        fieldGuard,
      })
    )
    .digest("hex");

  return {
    meetingId: id(meeting.id),
    meeting: String(meeting.meeting_name),
    raceId,
    raceNumber,
    status: "READY",
    reason: (
      rows.some((runner) => runner.position === 99)
        ? (
            hasDeadHeat
              ? "Dead heat verified — official DNF confirmation required"
              : "Non-finisher — official DNF confirmation required"
          )
        : hasDeadHeat
          ? "Dead heat verified against two observations"
          : "Verified against two observations"
    ) +
      (
        nonstarterIds.length
          ? ` — ${nonstarterIds.length} confirmed non-starter(s) will be scratched`
          : ""
      ),
    start: new Date(start).toISOString(),
    fingerprint,
    placeTerms,
    rows,
    fieldGuard,
    nonstarterIds,
    resultGuard,
  };
}

export async function listBulkResultMeetings(
  date: string = perthDate()
) {
  const db = await adminDatabase();

  approvedDate(date);

  const meetings = await read(
    db
      .from("meetings")
      .select("id,meeting_name")
      .eq("meeting_date", date)
      .order("meeting_name")
  );

  return {
    date,
    meetings: meetings.map((m) => ({
      id: id(m.id),
      name: String(m.meeting_name),
    })),
  };
}

export async function previewBulkResultMeeting(
  meetingId: number,
  date: string
): Promise<Preview[]> {
  const db = await adminDatabase();

  const { meeting, races } = await meetingAndRaces(
    db,
    meetingId,
    date
  );

  let evidence: Awaited<
    ReturnType<typeof evidenceForMeeting>
  > | null = null;

  let evidenceError = "";

  if (
    !meeting.abandoned_at &&
    races.some(
      (r) =>
        r.status === "published" && !r.abandoned_at
    )
  ) {
    try {
      evidence = await evidenceForMeeting(db, meeting);
    } catch (error) {
      evidenceError = errorText(error);
    }
  }

  const output: Preview[] = [];

  for (const race of races) {
    const base = {
      meetingId,
      meeting: String(meeting.meeting_name),
      raceId: id(race.id),
      raceNumber: id(race.race_number),
    };

    if (
      race.status !== "published" ||
      race.abandoned_at ||
      meeting.abandoned_at
    ) {
      output.push({
        ...base,
        status: "SKIPPED",
        reason: "Closed, draft or abandoned",
      });

      continue;
    }

    try {
      check(
        evidence,
        evidenceError || "Results evidence unavailable"
      );

      const {
        fieldGuard,
        resultGuard,
        nonstarterIds,
        ...preview
      } =
        await prepareRace(
          db,
          meeting,
          race,
          evidence
        );

      output.push(preview);
    } catch (error) {
      output.push({
        ...base,
        status: "REVIEW",
        reason: errorText(error),
      });
    }
  }

  return output;
}

export async function executeBulkResultRace(
  meetingId: number,
  raceId: number,
  date: string,
  fingerprint: string,
  confirmedDnf: boolean = false
) {
  let attempted = false;

  try {
    const db = await adminDatabase();

    check(
      typeof fingerprint === "string" &&
        /^[a-f0-9]{64}$/.test(fingerprint),
      "Missing approved race fingerprint"
    );

    const { meeting, races } = await meetingAndRaces(
      db,
      meetingId,
      date
    );

    const race = one(
      races.filter(
        (r) => id(r.id) === id(raceId)
      ),
      "Approved race unavailable"
    );

    const evidence = await evidenceForMeeting(
      db,
      meeting
    );

    let ready = await prepareRace(
      db,
      meeting,
      race,
      evidence
    );

    check(
      ready.fingerprint === fingerprint &&
        ready.rows &&
        ready.fieldGuard,
      "Race or evidence changed since preview"
    );

const hasDnf = ready.rows.some(
  (runner) => runner.position === 99
);

check(
  !hasDnf || confirmedDnf === true,
  "Official non-finisher confirmation required"
);

    if (ready.nonstarterIds.length > 0) {
      const administrator = await getCurrentProfile();

      check(
        administrator &&
          administrator.status === "active" &&
          ["admin", "staff_admin"].includes(
            administrator.role
          ),
        "Unauthorised resulting correction"
      );

      const approvedIds = [
        ...ready.nonstarterIds
      ].sort((a, b) => a - b);

      // From this point a database write may
      // have occurred.
      attempted = true;

      const correction = await db.rpc(
        "smartpunt_scratch_resulting_nonstarters",
        {
          p_race_id: raceId,
          p_runner_ids: approvedIds,
          p_scheduled_start: ready.start,
          p_administrator_id: administrator.id,
        }
      );

      const applied = correction.data as Row | null;

      check(
        !correction.error &&
          applied?.status === "APPLIED" &&
          Number(applied.race_id) === raceId &&
          Number(applied.changed_runners) ===
            approvedIds.length &&
          Array.isArray(applied.changed_runner_ids) &&
          JSON.stringify(
            applied.changed_runner_ids
              .map(id)
              .sort(
                (a: number, b: number) => a - b
              )
          ) === JSON.stringify(approvedIds) &&
          Number(applied.active_runners) ===
            ready.rows.filter(
              (row) => row.position !== null
            ).length &&
          applied.place_terms === ready.placeTerms &&
          Number(applied.audit_id) > 0 &&
          applied.calculator_recalculations === 0,
        correction.error?.message ||
          "Unable to verify resulting scratching correction"
      );

      // Re-read the complete race and official
      // results after the scratching correction.
      const refreshed = await meetingAndRaces(
        db,
        meetingId,
        date
      );

      const refreshedRace = one(
        refreshed.races.filter(
          (r) => id(r.id) === raceId
        ),
        "Corrected race unavailable"
      );

      const refreshedEvidence =
        await evidenceForMeeting(
          db,
          refreshed.meeting
        );

      const corrected = await prepareRace(
        db,
        refreshed.meeting,
        refreshedRace,
        refreshedEvidence
      );

      check(
        corrected.nonstarterIds.length === 0 &&
          corrected.resultGuard === ready.resultGuard,
        "Corrected field, predictions or official results changed"
      );

      ready = corrected;
    }

const form = new FormData();

if (hasDnf) {
  form.set("bulk_confirmed_dnf", "true");
}

    form.set("race_id", String(raceId));

    form.set(
      "bulk_expected_field",
      ready.fieldGuard
    );

    for (const row of ready.rows) {
      form.set(
        "finishing_position_" + row.id,
        String(row.position ?? "")
      );

      form.set(
        "starting_price_" + row.id,
        String(row.sp ?? "")
      );
    }

    attempted = true;

    const result = await settleRaceRunnersAction(
      form
    );

    check(
      result.success,
      result.error || "Settlement failed"
    );

    const closed = one(
      await read(
        db
          .from("races")
          .select("status")
          .eq("id", raceId)
      ),
      "Unable to verify closed race"
    );

    check(
      closed.status === "closed",
      "Race did not close"
    );

    const saved = await read(
      db
        .from("race_runners")
        .select(
          "id,scratched,finishing_position,starting_price,settled_at"
        )
        .eq("race_id", raceId)
    );

    check(
      saved.length === ready.rows.length,
      "Saved field count mismatch"
    );

    for (const row of ready.rows) {
      const r = one(
        saved.filter(
          (item) => id(item.id) === row.id
        ),
        "Saved runner missing"
      );

      check(
        r.scratched === (row.position === null) &&
          (
            row.position === null
              ? r.finishing_position === null &&
                r.starting_price === null
              : r.settled_at !== null &&
                Number(r.finishing_position) ===
                  row.position &&
                (
                  row.sp === null
                    ? r.starting_price === null
                    : r.starting_price !== null &&
                      Number(r.starting_price) === row.sp
                )
          ),
        "Saved runner outcome mismatch"
      );
    }

    const predictions = await predictionRows(
      db,
      raceId
    );

    for (const model of [
      predictions.calculator,
      predictions.power,
    ]) {
      for (const row of ready.rows.filter(
        (r) => r.position !== null
      )) {
        const p = one(
          model.filter(
            (r) => id(r.runner_id) === row.id
          ),
          "Saved prediction missing"
        );

        check(
          p.settled_at !== null &&
            Number(p.finishing_position) ===
              row.position,
          "Prediction outcome mismatch"
        );
      }
    }

    return {
      success: true,
      attempted,
      error: null,
    };
  } catch (error) {
    return {
      success: false,
      attempted,
      error: attempted
        ? "Settlement attempted — verify database before retrying: " +
          errorText(error)
        : errorText(error),
    };
  }
}
