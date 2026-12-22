const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");

const NOW = Date.parse("2026-12-22T02:00:00Z");
const START = "2026-12-22T02:50:00Z";

const input = {
  raceId: 12145,
  meetingDate: "2026-12-22",
  raceNumber: 1,
  runnerNumber: 2,
  pfMeetingId: "245163",
  pfRaceId: "1383762",
  pfRunnerId: "1129846",
};

const exact = {
  meetingId: "245163",
  raceId: "1383762",
  runnerId: "1129846",
  raceNo: 1,
  tabNo: 2,
  meetingDate: "22-12-2026",
};

const zero = {
  ...exact,
  raceId: "0",
  runnerId: "0",
};

const race = {
  meeting_id: input.pfMeetingId,
  race_id: input.pfRaceId,
  race_number: 1,
};

const runner = {
  race_id: input.pfRaceId,
  runner_id: input.pfRunnerId,
  tab_number: 2,
};

function endpoint(options = {}) {
  const payload = options.payload ?? [exact];

  const calls = {
    fallbackRace: 0,
    fallbackRunner: 0,
  };

  const snapshot = {
    id: 5305,
    endpoint: "scratchings",
    meeting_id: null,
    provider_status_code: 200,
    http_status: null,
    request_started_utc:
      options.collectedAt ?? "2026-12-22T01:55:00Z",
    saved_at_utc: "2026-12-22T01:55:01Z",
    raw_response: {
      status: 0,
      statusCode: 200,
      payLoad: payload,
    },
  };

  async function readRows(table, query) {
    if (table === "api_response_snapshots") {
      return [snapshot];
    }

    if (table === "races") {
      calls.fallbackRace++;

      assert.equal(
        query.filters.meeting_id,
        input.pfMeetingId
      );

      assert.equal(query.filters.race_number, "1");
      assert.equal(query.limit, 2);

      return options.races ?? [race];
    }

    if (table === "runners") {
      if (query.filters.runner_id) {
        return [runner];
      }

      calls.fallbackRunner++;

      assert.equal(
        query.filters.race_id,
        input.pfRaceId
      );

      assert.equal(query.filters.tab_number, "2");
      assert.equal(query.limit, 2);

      return options.runners ?? [runner];
    }

    throw new Error("Unexpected table: " + table);
  }

  class FixedDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [NOW]));
    }

    static now() {
      return NOW;
    }
  }

  const module = { exports: {} };

  const source = fs.readFileSync(
    path.join(
      __dirname,
      "../lib/punting-form-scratching-evidence.ts"
    ),
    "utf8"
  );

  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;

  vm.runInNewContext(compiled, {
    module,
    exports: module.exports,
    Date: FixedDate,
    Intl,

    require(name) {
      if (name === "server-only") {
        return {};
      }

      if (name === "@/lib/v2-explorer") {
        return { v2Rows: readRows };
      }

      if (
        name === "@/lib/punting-form-race-schedule"
      ) {
        return {
          async resolvePuntingFormRaceSchedule() {
            return {
              status: options.started
                ? "START_TIME_PASSED"
                : "BEFORE_START",
              scheduledStartUtc: START,
            };
          },
        };
      }

      throw new Error("Unexpected import: " + name);
    },
  });

  return {
    calls,
    run: () =>
      module.exports.resolvePuntingFormScratchingEvidence(
        input
      ),
  };
}

test("Exact provider IDs still work", async () => {
  const ep = endpoint();
  const result = await ep.run();

  assert.equal(
    result.status,
    "SCRATCHING_EVIDENCE_VERIFIED"
  );

  assert.equal(ep.calls.fallbackRace, 0);
  assert.equal(ep.calls.fallbackRunner, 0);
});

for (const record of [
  zero,
  { ...zero, raceId: 0, runnerId: 0 },
]) {
  test(
    "Both zero IDs independently resolve: " +
      typeof record.raceId,
    async () => {
      const ep = endpoint({
        payload: [record],
      });

      const result = await ep.run();

      assert.equal(
        result.pfRaceId,
        input.pfRaceId
      );

      assert.equal(
        result.pfRunnerId,
        input.pfRunnerId
      );

      assert.equal(
        result.providerEvidence.raceId,
        record.raceId
      );

      assert.equal(
        result.providerEvidence.runnerId,
        record.runnerId
      );

      assert.equal(ep.calls.fallbackRace, 1);
      assert.equal(ep.calls.fallbackRunner, 1);
      assert.equal(result.database_writes, 0);
      assert.equal(result.execution_authorised, false);
    }
  );
}

for (const [name, options, error] of [
  [
    "Partial zero IDs",
    { payload: [{ ...exact, raceId: "0" }] },
    /identity mismatch/,
  ],
  [
    "Missing IDs",
    { payload: [{ ...zero, runnerId: null }] },
    /identity mismatch/,
  ],
  [
    "Conflicting positive IDs",
    { payload: [{ ...exact, runnerId: "999" }] },
    /identity mismatch/,
  ],
  [
    "Duplicate exact and fallback",
    { payload: [exact, zero] },
    /Duplicate/,
  ],
  [
    "Duplicate fallback records",
    { payload: [zero, zero] },
    /Duplicate/,
  ],
  [
    "Wrong date",
    {
      payload: [
        { ...zero, meetingDate: "21-12-2026" },
      ],
    },
    /date mismatch/,
  ],
  [
    "Wrong meeting",
    {
      payload: [
        { ...zero, meetingId: "245164" },
      ],
    },
    /No positive/,
  ],
  [
    "Wrong race number",
    { payload: [{ ...zero, raceNo: 2 }] },
    /No positive/,
  ],
  [
    "Wrong TAB",
    { payload: [{ ...zero, tabNo: 3 }] },
    /No positive/,
  ],
  [
    "Ambiguous race",
    { payload: [zero], races: [race, race] },
    /Ambiguous/,
  ],
  [
    "Ambiguous TAB",
    { payload: [zero], runners: [runner, runner] },
    /Ambiguous/,
  ],
  [
    "Missing runner",
    { payload: [zero], runners: [] },
    /Ambiguous/,
  ],
  [
    "Different mapped race",
    {
      payload: [zero],
      races: [{ ...race, race_id: "999" }],
    },
    /warehouse identity mismatch/,
  ],
  [
    "Different mapped runner",
    {
      payload: [zero],
      runners: [{ ...runner, runner_id: "999" }],
    },
    /warehouse identity mismatch/,
  ],
  [
    "Stale evidence",
    {
      payload: [zero],
      collectedAt: "2026-12-22T00:55:00Z",
    },
    /stale/,
  ],
  [
    "Started race",
    { payload: [zero], started: true },
    /schedule is not eligible/,
  ],
]) {
  test(name + " is refused", async () => {
    await assert.rejects(
      endpoint(options).run(),
      error
    );
  });
}
