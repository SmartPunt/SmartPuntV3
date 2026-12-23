type Row = Record<string, unknown>;

function object(value: unknown): Row {
  const parsed =
    typeof value === "string"
      ? JSON.parse(value)
      : value;

  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed)
  ) {
    throw new Error(
      "Invalid recovery evidence object"
    );
  }

  return parsed as Row;
}

function id(value: unknown): string {
  const result = String(value ?? "");

  if (!/^[1-9]\d{0,17}$/.test(result)) {
    throw new Error("Invalid recovery identity");
  }

  return result;
}

export function recoveryPerthDate(
  date: Date
): string {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Australia/Perth",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function providerStart(value: unknown): number {
  const m =
    /^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{1,2}):(\d{2}):(\d{2}) (AM|PM)$/
      .exec(String(value ?? ""));

  if (!m) {
    throw new Error(
      "Invalid provider UTC schedule"
    );
  }

  const [
    ,
    month,
    day,
    year,
    hour,
    minute,
    second,
    period,
  ] = m;

  const h = Number(hour);

  if (
    h < 1 ||
    h > 12 ||
    Number(minute) > 59 ||
    Number(second) > 59
  ) {
    throw new Error(
      "Invalid provider UTC schedule"
    );
  }

  const d = new Date(
    Date.UTC(
      Number(year),
      Number(month) - 1,
      Number(day),
      h % 12 + (period === "PM" ? 12 : 0),
      Number(minute),
      Number(second)
    )
  );

  if (
    d.getUTCFullYear() !== Number(year) ||
    d.getUTCMonth() !== Number(month) - 1 ||
    d.getUTCDate() !== Number(day)
  ) {
    throw new Error(
      "Invalid provider UTC schedule"
    );
  }

  return d.getTime();
}

export function verifyRecoveryProgramme(
  meetingId: string,
  meetingDate: string,
  races: Row[],
  runners: Row[],
  snapshot: Row | undefined,
  now = Date.now()
) {
  if (
    meetingDate !==
    recoveryPerthDate(new Date(now))
  ) {
    throw new Error(
      "AUTOMATION_INELIGIBLE: Recovery requires today's meeting"
    );
  }

  if (!snapshot) {
    throw new Error(
      "AUTOMATION_DEFERRED: No stored Fields evidence"
    );
  }

  const saved = new Date(
    String(snapshot.saved_at_utc ?? "")
  ).getTime();

  if (
    !Number.isFinite(saved) ||
    saved > now ||
    recoveryPerthDate(new Date(saved)) !==
      meetingDate
  ) {
    throw new Error(
      "AUTOMATION_DEFERRED: Fields snapshot is not from today"
    );
  }

  const envelope = object(
    snapshot.raw_response
  );

  if (
    snapshot.endpoint !== "fields" ||
    id(snapshot.meeting_id) !== id(meetingId) ||
    ![200, "200"].includes(
      envelope.statusCode as number | string
    ) ||
    envelope.error ||
    envelope.errors
  ) {
    throw new Error(
      "Invalid recovery Fields evidence"
    );
  }

  const payload = object(envelope.payLoad);

  if (
    id(payload.meetingId) !== meetingId ||
    !Array.isArray(payload.races) ||
    races.length < 1 ||
    races.length > 50 ||
    payload.races.length !== races.length
  ) {
    throw new Error(
      "Recovery Fields race coverage mismatch"
    );
  }

  const seenRaces = new Set<string>();
  const seenNumbers = new Set<string>();

  let totalRunners = 0;

  const schedules = payload.races.map(
    (value: unknown) => {
      const field = object(value);

      const rid = id(field.raceId);
      const number = id(field.number);

      const matches = races.filter(
        r => id(r.race_id) === rid
      );

      if (
        seenRaces.has(rid) ||
        seenNumbers.has(number) ||
        matches.length !== 1 ||
        id(matches[0].meeting_id) !== meetingId ||
        id(matches[0].race_number) !== number
      ) {
        throw new Error(
          "Recovery race identity mismatch"
        );
      }

      seenRaces.add(rid);
      seenNumbers.add(number);

      const race = matches[0];

      const start = providerStart(
        field.startTimeUTC
      );

      const structuredStart =
        race.start_time_utc;

      if (
        !(structuredStart instanceof Date) &&
        (
          typeof structuredStart !== "string" ||
          !/(Z|[+-]\d{2}:?\d{2}|[+-]\d{2})$/i
            .test(structuredStart)
        )
      ) {
        throw new Error(
          "Invalid structured recovery schedule"
        );
      }

      const stored =
        structuredStart instanceof Date
          ? structuredStart.getTime()
          : Date.parse(
              String(structuredStart)
                .replace(" ", "T")
                .replace(
                  /([+-]\d{2})$/,
                  "$1:00"
                )
            );

      if (
        stored !== start ||
        recoveryPerthDate(new Date(start)) !==
          meetingDate
      ) {
        throw new Error(
          "Recovery schedule evidence mismatch"
        );
      }

      if (start <= now + 30 * 60_000) {
        throw new Error(
          "AUTOMATION_INELIGIBLE: First race too close or commenced"
        );
      }

      const entries = runners.filter(
        r => id(r.race_id) === rid
      );

      if (
        !Array.isArray(field.runners) ||
        entries.length < 1 ||
        field.runners.length !== entries.length
      ) {
        throw new Error(
          "Recovery Fields runner coverage mismatch"
        );
      }

      const seenIds = new Set<string>();
      const seenTabs = new Set<string>();

      for (const item of field.runners) {
        const entry = object(item);

        const runnerId = id(entry.runnerId);
        const tab = id(entry.tabNo);

        const matched = entries.filter(
          r =>
            id(r.runner_id) === runnerId &&
            id(r.tab_number) === tab
        );

        if (
          seenIds.has(runnerId) ||
          seenTabs.has(tab) ||
          matched.length !== 1 ||
          matched[0].horse_name !== entry.name
        ) {
          throw new Error(
            "Recovery Fields runner identity mismatch"
          );
        }

        seenIds.add(runnerId);
        seenTabs.add(tab);
      }

      totalRunners += entries.length;

      return {
        pf_race_id: rid,
        race_number: Number(number),
        scheduled_start_utc:
          new Date(start).toISOString(),
      };
    }
  );

  if (totalRunners !== runners.length) {
    throw new Error(
      "Unexpected recovery runner coverage"
    );
  }

  return schedules.sort(
    (a, b) => a.race_number - b.race_number
  );
}
