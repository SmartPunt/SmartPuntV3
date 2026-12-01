"use client";
import Link from "next/link";
import { useState } from "react";
import {
  validatePuntingFormMeeting,
  importPuntingFormMeeting,
  validatePuntingFormRunnerRepair,
  testPuntingFormRunnerRepair,
  repairPuntingFormRunners,
} from "./import-actions";

type Row = Record<string, unknown>;
function row(v: unknown): Row {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("Invalid preview object");
  return v as Row;
}
function rows(v: unknown): Row[] {
  if (!Array.isArray(v)) throw new Error("Missing preview rows");
  return v.map(row);
}
function text(v: unknown): string { if(typeof v === "boolean") return v ? "Yes" : "No"; return typeof v === "string" || typeof v === "number" ? String(v) : "—"; }
function messages(v: unknown): string[] { return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []; }
type Preview = { meeting: Row; races: { race: Row; ordinary: Row[]; emergency: Row[]; warnings: string[] }[]; blockers: string[] };
function parse(v: unknown): Preview {
  const p = row(v);
  if (p.mode !== "OFFLINE_MEETING_PREVIEW" || p.import_ready !== false) throw new Error("Select a Stage 2 offline meeting preview.");
  const meeting = row(p.meeting);
  const races = rows(p.races).map(r => ({ race: row(r.race), ordinary: rows(r.runners_json_preview), emergency: rows(r.emergency_runners_preview), warnings: messages(r.warnings) }));
  if (!races.length || races.length > 50) throw new Error("Invalid race count");
  const ids = new Set<string>();
  for (const r of races) {
    const id = text(r.race.provider_race_id);
    if (id === "—" || ids.has(id) || text(r.race.provider_meeting_id) !== text(meeting.provider_meeting_id)) throw new Error("Race identity mismatch");
    ids.add(id);
    if (r.ordinary.length + r.emergency.length > 100) throw new Error("Invalid runner count");
  }
  const counts = row(p.counts);
  if (counts.races !== races.length || counts.ordinary_entries !== races.reduce((n,r)=>n+r.ordinary.length,0) || counts.emergency_entries !== races.reduce((n,r)=>n+r.emergency.length,0)) throw new Error("Preview counts do not reconcile");
  return { meeting, races, blockers: messages(p.blockers) };
}
export default function MeetingPreview({initialPreview, options, selected, serverError}: {initialPreview: unknown; options: {id:string;label:string}[]; selected:string; serverError:string}) {
const [preview] = useState<Preview | null>(() =>
  initialPreview ? parse(initialPreview) : null
);
const [validating, setValidating] = useState(false);
const [validationResult, setValidationResult] = useState("");
const [validationError, setValidationError] = useState("");
const [importing, setImporting] = useState(false);
const [importResult, setImportResult] = useState("");
const [importError, setImportError] = useState("");
const [missingRaces, setMissingRaces] = useState(0);
const [proposedRunners, setProposedRunners] = useState(0);

const [repairValidating, setRepairValidating] =
  useState(false);

const [repairResult, setRepairResult] =
  useState("");

const [repairError, setRepairError] =
  useState("");

const [rollbackPassed, setRollbackPassed] =
  useState(false);

const repairMeetingName = String(
  preview?.meeting.meeting_name ?? ""
).trim().toLowerCase();

const repairExpectedCounts: Record<string, number> = {
  bendigo: 16,
  narromine: 28,
  taree: 3,
  albany: 6,
};

const repairExpectedDates: Record<string, string> = {
  bendigo: "2026-12-01",
  narromine: "2026-12-01",
  taree: "2026-12-01",
  albany: "2026-12-03",
};

const expectedRepairCount =
  repairExpectedCounts[repairMeetingName] ?? 0;

const repairEligible =
  preview?.meeting.meeting_date ===
    repairExpectedDates[repairMeetingName] &&
  expectedRepairCount > 0 &&
  (
    repairMeetingName !== "albany" ||
    selected === "244570"
  );

async function handleRollbackRunnerRepair() {
  if (
    !selected ||
    !repairEligible ||
    repairValidating ||
    validating ||
    importing ||
    !repairResult ||
    repairError
  ) {
    return;
  }

  const validated = JSON.parse(repairResult);

  if (
    validated.mode !== "REPAIR_VALIDATION_ONLY" ||
    Number(validated.missing_runners_identified) !==
      expectedRepairCount
  ) {
    return;
  }

  setRollbackPassed(false);
  setRepairValidating(true);
  setRepairError("");

  try {
    const response =
      await testPuntingFormRunnerRepair(selected);

    if (!response.success) {
      setRepairError(
        response.error || "Rollback test failed"
      );
      return;
    }

    const result = response.result;

    setRepairResult(
      JSON.stringify(result, null, 2)
    );

    if (
      result?.mode !== "REPAIR_VALIDATION_ONLY" ||
      result?.rollback_test !== "PASS" ||
      result?.rollback_confirmed !== true ||
      result?.post_rollback_validation_matched !== true ||
      Number(result?.test_runners_inserted) !==
        expectedRepairCount ||
      Number(result?.permanent_runner_records_created) !== 0 ||
      Number(result?.permanent_horse_records_created) !== 0
    ) {
      setRepairError(
        "Rollback verification failed. Do not proceed."
      );
      return;
    }

    setRollbackPassed(true);

  } catch {
    setRepairError(
      "Rollback response unavailable. Check database state."
    );
  } finally {
    setRepairValidating(false);
  }
}

async function handlePermanentRunnerRepair() {
  if (
    !selected ||
    !repairEligible ||
    !rollbackPassed ||
    !repairResult ||
    repairError ||
    repairValidating ||
    validating ||
    importing
  ) {
    return;
  }

  const validated = JSON.parse(repairResult);

  if (
    validated.mode !== "REPAIR_VALIDATION_ONLY" ||
    validated.rollback_test !== "PASS" ||
    validated.rollback_confirmed !== true ||
    Number(validated.missing_runners_identified) !==
      expectedRepairCount
  ) {
    return;
  }

  const approved = window.confirm(
    `Restore ${expectedRepairCount} missing runners ` +
    `for ${repairMeetingName}?\n\n` +
    `Existing races and runners will be preserved.\n` +
    `This will permanently create missing runner records.\n\n` +
    `Continue with permanent repair?`
  );

  if (!approved) return;

  setRepairValidating(true);
  setRepairResult("");
  setRepairError("");

  try {
    const response = await repairPuntingFormRunners(
      selected,
      "RESTORE_MISSING_RUNNERS"
    );

    if (!response.success) {
      setRepairError(
        response.error || "Runner repair failed"
      );
      return;
    }

    const result = response.result;

    if (
      result?.mode !== "RUNNER_REPAIR" ||
      result?.repair_verification !== "PASS" ||
      Number(result?.new_runners) !==
        expectedRepairCount ||
      Number(result?.remaining_missing_runners) !== 0
    ) {
      setRepairError(
        "Repair response requires reconciliation. Do not retry."
      );

      setRepairResult(
        JSON.stringify(result, null, 2)
      );

      return;
    }

    setRepairResult(
      JSON.stringify(result, null, 2)
    );

  } catch {
    setRepairError(
      "Repair response unavailable. Check database state before retrying."
    );
  } finally {
    setRepairValidating(false);
  }
}

async function handleValidateRunnerRepair() {
  setRollbackPassed(false);
  if (
    !selected ||
    !repairEligible ||
    repairValidating ||
    validating ||
    importing
  ) {
    return;
  }

  setRepairValidating(true);
  setRepairResult("");
  setRepairError("");

  try {
    const response =
      await validatePuntingFormRunnerRepair(selected);

    if (!response.success) {
      setRepairError(
        response.error || "Runner repair validation failed"
      );
      return;
    }

    const result = response.result;

    if (
      result?.mode !== "REPAIR_VALIDATION_ONLY" ||
      Number(result?.new_runners) !== 0 ||
      Number(result?.missing_runners_identified) !==
        expectedRepairCount
    ) {
      setRepairError(
        "Repair validation totals do not match the approved repair scope."
      );

      setRepairResult(
        JSON.stringify(result, null, 2)
      );

      return;
    }

    setRepairResult(
      JSON.stringify(result, null, 2)
    );
  } catch {
    setRepairError(
      "Unable to validate runner repair"
    );
  } finally {
    setRepairValidating(false);
  }
}

async function handleImportMeeting() {
  if (
    !selected ||
    importing ||
    validating ||
    repairValidating ||
    missingRaces <= 0
  ) {
    return;
  }

  const meetingLabel =
    options.find((option) => option.id === selected)?.label ||
    selected;

  const approved = window.confirm(
    `Import ${meetingLabel}?\n\n` +
    `Expected new races: ${missingRaces}\n` +
    `Expected new runner records: ${proposedRunners}\n\n` +
    `All new races will remain drafts.\n` +
        `Emergency entries are included but are not confirmed starters.\n` +
    `Scratchings and place terms remain provisional.\n\n` +
    `Continue with permanent draft import?`
  );

  if (!approved) return;

  setImporting(true);
  setImportResult("");
  setImportError("");
  setMissingRaces(0);

  try {
    const response = await importPuntingFormMeeting(selected);

    if (response.success) {
      setImportResult(
        JSON.stringify(response.result, null, 2)
      );
      setValidationResult("");
    } else {
      setImportError(
        response.error || "Import failed"
      );
    }
  } catch {
    setImportError(
      "Import response unavailable. Validate again before retrying."
    );
  } finally {
    setImporting(false);
  }
}

async function handleValidateMeeting() {
if (
  !selected ||
  validating ||
  importing ||
  repairValidating
) return;

setMissingRaces(0);
setProposedRunners(0);
setImportResult("");
setImportError("");

  setValidating(true);
  setValidationResult("");
  setValidationError("");

  try {
    const response = await validatePuntingFormMeeting(selected);

if (response.success) {
  setValidationResult(
    JSON.stringify(response.result, null, 2)
  );

  setMissingRaces(
    Number(response.result?.missing_races ?? 0)
  );

  setProposedRunners(
    Number(response.result?.proposed_new_runners ?? 0)
  );
    } else {
      setValidationError(
        response.error || "Validation failed"
      );
    }
  } catch {
    setValidationError("Unable to validate meeting");
  } finally {
    setValidating(false);
  }
}
  return <main className="min-h-screen bg-zinc-950 p-4 text-white lg:p-8"><div className="mx-auto max-w-6xl space-y-5">
    <Link href="/admin/race-builder" className="text-sm text-amber-300">Back to Race Builder</Link>
    <h1 className="text-2xl font-bold text-amber-200">Import from Punting Form</h1>
    <p className="text-sm text-zinc-300">Stage 3E.4 — validate and import upcoming meetings into SmartPunt V1 as unpublished drafts.</p>
    <form method="get" className="rounded-xl border border-white/15 p-4 space-y-3"><label className="block">Select V2 meeting (today + four days)<select name="meeting" defaultValue={selected} className="mt-2 block w-full rounded bg-zinc-800 p-3"><option value="">Choose meeting</option>{options.map(o=><option key={o.id} value={o.id}>{o.label}</option>)}</select></label><button className="rounded bg-amber-300 px-4 py-2 font-semibold text-black">Load preview</button>{!options.length && <p>No available meetings.</p>}</form>
    {serverError && <p role="alert" className="text-red-300">{serverError}</p>}

    {selected && repairEligible && (
      <section className="rounded-xl border border-amber-300/40 p-4 space-y-3">
        <h2 className="text-lg font-semibold text-amber-200">
          Existing Race Runner Repair
        </h2>

        <p className="text-sm text-zinc-300">
          Restricted repair for the approved meeting and races.
          Existing races, runners and horse profiles will
          be preserved. A successful rollback test is required
          before permanent restoration.
        </p>

        <p className="font-semibold text-amber-200">
          {text(preview?.meeting.meeting_name)}
          {" · "}
          {expectedRepairCount} expected missing runners
        </p>

        <button
          type="button"
          disabled={
            repairValidating ||
            validating ||
            importing
          }
          onClick={handleValidateRunnerRepair}
          className="rounded bg-amber-300 px-4 py-2 font-semibold text-black disabled:opacity-50"
        >
          {repairValidating
            ? "Validating runner repair..."
            : "Validate missing runners"}
        </button>

        {repairError && (
          <div
            role="alert"
            className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-red-300"
          >
            {repairError}
          </div>
        )}

        {repairResult && (
          <div className="rounded-lg border border-white/20 p-3">
            <p className={
              repairError
                ? "font-semibold text-amber-300"
                : "font-semibold text-emerald-300"
            }>
              {repairError
                ? "Runner repair requires review"
                : JSON.parse(repairResult).mode === "RUNNER_REPAIR"
                  ? "Permanent runner repair successful"
                  : "Runner repair validation successful"}
            </p>

            <pre className="mt-2 overflow-x-auto whitespace-pre-wrap text-sm">
              {repairResult}
            </pre>
          </div>
        )}

        {repairResult &&
          !repairError &&
          !rollbackPassed &&
          JSON.parse(repairResult).mode ===
            "REPAIR_VALIDATION_ONLY" &&
          Number(
            JSON.parse(repairResult)
              .missing_runners_identified
          ) === expectedRepairCount && (
            <button
              type="button"
              disabled={
                repairValidating ||
                validating ||
                importing
              }
              onClick={handleRollbackRunnerRepair}
              className="rounded bg-amber-300 px-4 py-2 font-semibold text-black disabled:opacity-50"
            >
              Run rollback test
            </button>
        )}

        {rollbackPassed && (
          <p className="font-semibold text-emerald-300">
            Rollback test passed — no permanent records created.
          </p>
        )}

        {repairResult &&
          !repairError &&
          rollbackPassed &&
          JSON.parse(repairResult).mode ===
            "REPAIR_VALIDATION_ONLY" &&
          Number(
            JSON.parse(repairResult)
              .missing_runners_identified
          ) === expectedRepairCount && (
            <button
              type="button"
              disabled={
                repairValidating ||
                validating ||
                importing
              }
              onClick={handlePermanentRunnerRepair}
              className="rounded bg-emerald-400 px-4 py-2 font-semibold text-black disabled:opacity-50"
            >
              Restore {expectedRepairCount} missing runners
            </button>
        )}

        <p className="text-xs text-zinc-400">
          Permanent repair is restricted to the approved
          races and missing runner identities. Existing
          races and runner records will be preserved.
        </p>
      </section>
    )}

{selected && initialPreview != null && (
  <section className="rounded-xl border border-amber-300/30 p-4 space-y-3">
    <h2 className="text-lg font-semibold text-amber-200">
      SmartPunt V1 Import Validation
    </h2>

    <p className="text-sm text-zinc-300">
      Validate the selected V2 meeting against existing
      SmartPunt races and runners. No records will be created.
    </p>

    <button
      type="button"
disabled={validating || importing || repairValidating}
      onClick={handleValidateMeeting}
      className="rounded bg-amber-300 px-4 py-2 font-semibold text-black disabled:opacity-50"
    >
      {validating ? "Validating meeting..." : "Validate V1 meeting"}
    </button>

    {validationResult && (
      <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3">
        <p className="font-semibold text-emerald-300">
          Validation successful
        </p>
        <pre className="mt-2 overflow-x-auto whitespace-pre-wrap text-sm">
          {validationResult}
        </pre>
      </div>
    )}

{validationError && (
  <div role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-red-300">
    {validationError}
  </div>
)}

{missingRaces > 0 && (
  <div className="rounded-lg border border-amber-300/30 p-3 space-y-3">
    <p className="font-semibold text-amber-200">
      {missingRaces} missing races · {proposedRunners} proposed runners
    </p>

    <p className="text-sm text-zinc-300">
      New races will be created as unpublished drafts.
      Existing races and horse master records will be preserved.
    </p>

    <button
      type="button"
disabled={importing || validating || repairValidating}
      onClick={handleImportMeeting}
      className="rounded bg-amber-300 px-4 py-2 font-semibold text-black disabled:opacity-50"
    >
      Import draft meeting
    </button>
  </div>
)}

{importing && (
  <p className="font-semibold text-amber-300">
    Importing draft meeting. Please wait...
  </p>
)}

{importResult && (
  <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3">
    <p className="font-semibold text-emerald-300">
      Draft import successful
    </p>

    <pre className="mt-2 overflow-x-auto whitespace-pre-wrap text-sm">
      {importResult}
    </pre>

    <Link
      href="/admin/race-builder"
      className="mt-3 inline-block text-amber-300"
    >
      Open Race Builder
    </Link>
  </div>
)}

{importError && (
  <div role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-red-300">
    {importError}
  </div>
)}
  </section>
)}
    {preview && <><section className="rounded-xl border border-amber-300/30 p-4"><h2 className="text-xl font-semibold">{text(preview.meeting.meeting_name)} · {text(preview.meeting.meeting_date)}</h2><p>{preview.races.length} races · {preview.races.reduce((n,r)=>n+r.ordinary.length,0)} ordinary · {preview.races.reduce((n,r)=>n+r.emergency.length,0)} emergencies</p><p>Track condition (stored evidence): {text(preview.meeting.track_condition)}</p><p className="text-sm">Conditions collected (UTC): {text(preview.meeting.conditions_collected_utc)}</p><p className="text-sm">Provider condition update: {text(preview.meeting.condition_provider_update)}</p><p className="text-sm">Scratchings collected (UTC): {text(preview.meeting.scratchings_collected_utc)}</p><p className="text-sm">Unverified entries are not confirmed starters. Evidence may be stale.</p><p className="mt-2 font-semibold text-amber-300">PROVISIONAL DATA — REVIEW BEFORE PUBLICATION</p>{preview.blockers.map((b,i)=><p key={i} className="text-sm text-zinc-300">{b}</p>)}</section>
    {preview.races.map(r=><details key={text(r.race.provider_race_id)} className="rounded-xl border border-white/15 p-4"><summary className="cursor-pointer font-semibold">Race {text(r.race.race_number)} · {text(r.race.distance_m)}m · {r.ordinary.length} ordinary / {r.emergency.length} emergencies</summary><p className="mt-2 text-sm">{text(r.race.race_name)} · UTC {text(r.race.start_time_utc)}</p>{r.warnings.map((w,i)=><p key={i} className="text-sm text-amber-300">{w}</p>)}{[ {label:"Ordinary entries", entries:r.ordinary}, {label:"Emergencies — not confirmed starters",entries:r.emergency} ].map(group=><div key={group.label} className="mt-4 overflow-x-auto"><h3 className="font-semibold">{group.label}</h3><table className="w-full text-left text-sm"><thead><tr>{["No.","Horse","Barrier","Weight","Claim","Apprentice","Jockey","Trainer","Prize money","Form (source)","Scratchings","Track","Distance","Good","Soft","Heavy","Synthetic"].map(h=><th key={h} className="p-2">{h}</th>)}</tr></thead><tbody>{group.entries.map((runner,i)=><tr key={i} className="border-t border-white/10">{["runner_number","horse_name","barrier","weight_kg","apprentice_claim_kg","is_apprentice","jockey_name","trainer_name","prize_money","form_last_6","scratching_status_preview","track_form_last_6","distance_form_last_6","good_track_record","soft_track_record","heavy_track_record","synthetic_track_record"].map(k=><td key={k} className="whitespace-nowrap p-2">{text(runner[k])}</td>)}</tr>)}</tbody></table></div>)}</details>)}
    </>}
  </div></main>;
}
