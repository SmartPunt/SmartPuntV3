"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

import {
  listBulkResultMeetings,
  previewBulkResultMeeting,
  executeBulkResultRace,
} from "@/lib/punting-form-day-results";

type Preview = Awaited<
  ReturnType<typeof previewBulkResultMeeting>
>[number];

function perthDate() {
  const parts = new Intl.DateTimeFormat("en-AU", {
    timeZone: "Australia/Perth",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());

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

export default function AdminBulkRaceResults() {
  const router = useRouter();

  const [today, setToday] = useState("");
  const [date, setDate] = useState("");
  const [previewedDate, setPreviewedDate] =
    useState("");

  const [races, setRaces] = useState<Preview[]>([]);
  const [log, setLog] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [blocked, setBlocked] = useState(false);

  useEffect(() => {
    const currentDate = perthDate();

    setToday(currentDate);
    setDate(currentDate);
  }, []);

  const ready = races.filter(
    (r) => r.status === "READY"
  );

  const review = races.filter(
    (r) => r.status === "REVIEW"
  );

  const skipped = races.filter(
    (r) => r.status === "SKIPPED"
  );

  const activeRunners = ready.reduce(
    (sum, race) =>
      sum +
      (race.rows || []).filter(
        (r) => r.position !== null
      ).length,
    0
  );

  function addLog(message: string) {
    setLog((previous) => [
      ...previous,
      message,
    ]);
  }

  function handleDateChange(selectedDate: string) {
    if (busy || blocked) return;

    setDate(selectedDate);

    // Previous approvals must not carry over
    // to another racing date.
    setPreviewedDate("");
    setRaces([]);
    setLog([]);
  }

  async function handlePreview() {
    if (busy || blocked || !date) return;

    const requestedDate = date;

    if (requestedDate > perthDate()) {
      setLog([
        "Future racing dates cannot be settled.",
      ]);
      return;
    }

    setBusy(true);
    setRaces([]);
    setLog([]);
    setPreviewedDate("");

    try {
      const day = await listBulkResultMeetings(
        requestedDate
      );

      if (day.date !== requestedDate) {
        throw new Error(
          "Racing date mismatch. Run a fresh preview."
        );
      }

      if (day.meetings.length === 0) {
        addLog(
          `No SmartPunt meetings found for ${requestedDate}.`
        );
        return;
      }

      for (const meeting of day.meetings) {
        addLog(
          `Checking ${meeting.name}...`
        );

        try {
          const preview =
            await previewBulkResultMeeting(
              meeting.id,
              day.date
            );

          setRaces((previous) => [
            ...previous,
            ...preview,
          ]);

          addLog(
            `${meeting.name}: ${
              preview.filter(
                (r) => r.status === "READY"
              ).length
            } ready, ${
              preview.filter(
                (r) => r.status === "REVIEW"
              ).length
            } require review.`
          );
        } catch (error) {
          addLog(
            `${meeting.name}: unable to preview — ${
              error instanceof Error
                ? error.message
                : "Unknown error"
            }`
          );
        }
      }

      setPreviewedDate(day.date);

      addLog(
        "Preview complete. No results have been saved."
      );
    } catch (error) {
      addLog(
        error instanceof Error
          ? error.message
          : "Unable to load racing day."
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleSettle() {
    if (
      busy ||
      blocked ||
      ready.length === 0 ||
      !date ||
      previewedDate !== date
    ) {
      return;
    }

    const approvedDate = previewedDate;

    const confirmed = window.confirm(
      `Settle ${ready.length} eligible races for ${approvedDate}?` +
      "\n\nConfirm that the displayed results are official and final." +
      "\n\nDo not use other race controls or have another administrator settle these races while the batch runs." +
      "\n\nExisting predictions will not be recalculated."
    );

    if (!confirmed) return;

    const nonFinishers = ready.flatMap((race) =>
      (race.rows ?? [])
        .filter((runner) => runner.position === 99)
        .map(
          (runner) =>
            `Race ID ${race.raceId} — Runner No. ${runner.tab}`
        )
    );

    const confirmedDnf =
      nonFinishers.length > 0 &&
      window.confirm(
        "Please confirm that the following runners officially started but FAILED TO FINISH, and were not scratched or declared non-runners:\n\n" +
          nonFinishers.join("\n")
      );

    if (
      nonFinishers.length > 0 &&
      !confirmedDnf
    ) {
      return;
    }

    const approved = [...ready].sort((a, b) =>
      String(a.start).localeCompare(
        String(b.start)
      )
    );

    setBusy(true);
    setLog([]);

    try {
      for (const race of approved) {
        const label =
          `${race.meeting} R${race.raceNumber}`;

        addLog(`${label}: settling...`);

        const result = await executeBulkResultRace(
          race.meetingId,
          race.raceId,
          approvedDate,
          race.fingerprint || "",
          confirmedDnf
        );

        if (!result.success) {
          setPreviewedDate("");

          if (result.attempted) {
            setBlocked(true);
          }

          setRaces((previous) =>
            previous.map((item) =>
              item.raceId === race.raceId
                ? {
                    ...item,
                    status: "REVIEW",
                    reason:
                      result.error ||
                      "Settlement refused",
                  }
                : item
            )
          );

          addLog(
            `${label}: STOP — ${result.error}`
          );

          addLog(
            result.attempted
              ? "Database verification required before retrying."
              : "No settlement attempted for this race. Run a fresh preview."
          );

          return;
        }

        setRaces((previous) =>
          previous.map((item) =>
            item.raceId === race.raceId
              ? {
                  ...item,
                  status: "SKIPPED",
                  reason:
                    "Settled and verified",
                }
              : item
          )
        );

        addLog(
          `${label}: settled and verified.`
        );
      }

      addLog(
        "Bulk settlement completed. Check the Race Archive."
      );
    } catch (error) {
      setBlocked(true);
      setPreviewedDate("");

      addLog(
        "Settlement outcome uncertain. " +
          "Verify the database before retrying. " +
          (
            error instanceof Error
              ? error.message
              : ""
          )
      );
    } finally {
      setBusy(false);
      router.refresh();
    }
  }

  return (
    <section className="mb-6 rounded-2xl border border-amber-400/30 bg-black/80 p-5">
      <h2 className="text-lg font-bold text-amber-300">
        Bulk Race Results
      </h2>

      <p className="mt-2 text-sm text-zinc-300">
        Import and validate results from Punting Form
        for the selected racing date. Only eligible
        races can be settled.
      </p>

      <div className="mt-4 flex flex-wrap items-end gap-3">
        <div>
          <label
            htmlFor="bulk-results-date"
            className="mb-1 block text-sm font-semibold text-zinc-300"
          >
            Racing date
          </label>

          <input
            id="bulk-results-date"
            type="date"
            value={date}
            max={today || undefined}
            disabled={busy || blocked || !today}
            onFocus={() => setToday(perthDate())}
            onChange={(event) =>
              handleDateChange(event.target.value)
            }
            className="rounded-xl border border-white/20 bg-zinc-900 px-4 py-2 text-white [color-scheme:dark] disabled:opacity-40"
          />
        </div>

        <button
          type="button"
          disabled={busy || blocked || !today}
          onClick={() => {
            const currentDate = perthDate();
            setToday(currentDate);
            handleDateChange(currentDate);
          }}
          className="rounded-xl border border-white/20 px-4 py-2 text-sm font-semibold text-zinc-300 hover:bg-white/10 disabled:opacity-40"
        >
          Today
        </button>
      </div>

      {date && date !== today && (
        <p className="mt-2 text-sm text-amber-300">
          Historical racing date selected.
          Existing results will not be overwritten.
        </p>
      )}

      <div className="my-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
        {[
          ["Ready", ready.length],
          ["Review", review.length],
          ["Skipped", skipped.length],
          ["Eligible starters", activeRunners],
        ].map(([label, value]) => (
          <div
            key={label}
            className="rounded-xl border border-white/10 p-3"
          >
            <div className="text-xs text-zinc-400">
              {label}
            </div>

            <div className="text-2xl font-bold">
              {value}
            </div>
          </div>
        ))}
      </div>

      <div className="flex flex-wrap gap-3">
        <button
          type="button"
          disabled={
            busy ||
            blocked ||
            !date ||
            !today ||
            date > today
          }
          onClick={handlePreview}
          className="rounded-xl bg-amber-400 px-4 py-2 font-bold text-black disabled:opacity-40"
        >
          Import and Validate All Results
        </button>

        <button
          type="button"
          disabled={
            busy ||
            blocked ||
            ready.length === 0 ||
            !date ||
            previewedDate !== date
          }
          onClick={handleSettle}
          className="rounded-xl bg-emerald-600 px-4 py-2 font-bold text-white disabled:opacity-40"
        >
          Settle All {ready.length} Eligible Races
        </button>
      </div>

      {blocked && (
        <p className="mt-3 font-semibold text-red-400">
          Settlement stopped. Database verification
          required before retrying.
        </p>
      )}

      <div className="mt-4 space-y-2">
        {races.map((race) => (
          <details
            key={race.raceId}
            className="rounded-xl border border-white/10 p-3"
          >
            <summary className="cursor-pointer text-sm">
              <span className="font-semibold">
                {race.meeting} R{race.raceNumber}
              </span>

              {" — "}

              <span
                className={
                  race.status === "READY"
                    ? "text-emerald-400"
                    : race.status === "REVIEW"
                      ? "text-amber-300"
                      : "text-zinc-400"
                }
              >
                {race.status}
              </span>

              {" — "}
              {race.reason}
            </summary>

            {race.placeTerms && (
              <p className="my-2 text-xs text-zinc-400">
                Place terms: {race.placeTerms}
              </p>
            )}

            {race.rows && (
              <div className="mt-2 space-y-1 text-sm">
                {[...race.rows]
                  .sort(
                    (a, b) =>
                      (a.position ?? 999) -
                      (b.position ?? 999)
                  )
                  .map((runner) => (
                    <div key={runner.id}>
                      {runner.position === null
                        ? "SCR"
                        : runner.position === 99
                          ? "DNF"
                          : runner.position}

                      {" — "}
                      {runner.tab}. {runner.name}

                      {runner.sp !== null
                        ? ` — SP $${runner.sp.toFixed(2)}`
                        : ""}
                    </div>
                  ))}
              </div>
            )}
          </details>
        ))}
      </div>

      {log.length > 0 && (
        <div
          className="mt-4 max-h-64 overflow-y-auto rounded-xl bg-white/5 p-3 text-sm"
          aria-live="polite"
        >
          {log.map((line, index) => (
            <div
              key={index}
              className="py-1"
            >
              {line}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
