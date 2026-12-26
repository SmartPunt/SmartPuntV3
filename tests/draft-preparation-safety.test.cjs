const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");

const routePath = path.join(
  __dirname,
  "../app/api/internal/punting-form-draft-preparation/route.ts"
);

const source = fs.readFileSync(routePath, "utf8");

const compiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText;

const SECRET =
  "offline-draft-preparation-test-secret";

const RACE_ID = 12010;
const MEETING_ID = 1615;

const SCORING = "a".repeat(32);
const PREDICTIONS = "b".repeat(32);
const SAVED = "c".repeat(32);

const START = new Date(
  Date.now() + 3600000
).toISOString();

const PREVIEW = {
  mode: "draft_preview",
  raceId: RACE_ID,
};

const EXECUTE = {
  mode: "draft_execute",
  raceId: RACE_ID,
  expectedScoringFingerprint: SCORING,
  expectedPredictionStateFingerprint: PREDICTIONS,
  expectedScheduledStart: START,
  expectedActiveRunners: 2,
};

function createEndpoint(options = {}) {
  const calls = {
    calculation: 0,
    rpc: 0,
    client: 0,
    rpcName: null,
    rpcParameters: null,
  };

  const calculatorPredictions = [1, 2].map(
    (runnerId) => ({
      race_id: RACE_ID,
      runner_id: runnerId,
      horse_id: runnerId + 100,
      scoring_version: "v7.4",
      audit_json: {
        sections: {
          condition: {
            details: ["Track condition: Good"],
          },
        },
      },
    })
  );

  const powerRatingPredictions = [1, 2].map(
    (runnerId) => ({
      race_id: RACE_ID,
      runner_id: runnerId,
      horse_id: runnerId + 100,
      track_condition: "Good",
      meeting_date: "2026-12-19",
    })
  );

  const calculation = {
    success: true,
    mode: "DRAFT_CALCULATION_ONLY",
    status: "DRAFT_CALCULATION_READY",

    raceId: RACE_ID,
    meetingId: MEETING_ID,
    meetingDate: "2026-12-19",

    pfMeetingId: "245125",
    pfRaceId: "999999",

    scheduled_start_utc: START,

    scoringVersion: "v7.4",
    scoring_fingerprint: SCORING,
    prediction_state_fingerprint: PREDICTIONS,

    track_condition: "Good",
    active_runner_count: 2,

    calculatorPredictions,
    powerRatingPredictions,

    calculatedAt: new Date().toISOString(),
    scoringCapture: {
      scoringInputs: {
        activeRace: { id: RACE_ID },
        races: [{ id: RACE_ID }],
        runners: [{ id: 1 }, { id: 2 }],
        horses: [],
        meetings: [{ id: MEETING_ID }],
        jockeyProfiles: [],
      },
      originalField: [
        { id: 1, scratched: false },
        { id: 2, scratched: false },
        { id: 3, scratched: true },
      ],
    },

    calculator_coverage_matches: true,
    power_coverage_matches: true,

    calculator_released: false,
    publication_authorised: false,
    execution_authorised: false,

    database_writes: 0,
    calculator_recalculations: 1,

    ...options.calculation,
  };

  const saved = {
    status: "PREPARED",

    race_id: RACE_ID,
    meeting_id: MEETING_ID,
    race_status: "draft",

    scoring_version: "v7.4",
    scoring_fingerprint: SCORING,
    prediction_state_fingerprint: SAVED,

    active_runners: 2,
    calculator_predictions: 2,
    power_predictions: 2,

    track_condition: "Good",
    calculator_released: false,
    publication_authorised: false,

    prepared_at: new Date().toISOString(),

    ...(options.env?.SMARTPUNT_V1_DRAFT_SCORING_CAPTURE_RACE_ID ===
      String(RACE_ID)
      ? {
          scoring_inputs_captured: true,
          scoring_input_capture_id: 1,
          capture_source: "draft_preparation",
          captured_prediction_fingerprint: SAVED,
        }
      : {}),

    ...options.saved,
  };

  const database = {
    async rpc(name, parameters) {
      calls.rpc += 1;
      calls.rpcName = name;
      calls.rpcParameters = parameters;

      assert.equal(
        name,
        options.env?.SMARTPUNT_V1_DRAFT_SCORING_CAPTURE_RACE_ID ===
          String(RACE_ID)
          ? "smartpunt_save_predictions_with_scoring_inputs"
          : "smartpunt_save_draft_predictions"
      );

      if (options.rpcThrows) {
        throw new Error(
          "OFFLINE_AMBIGUOUS_EXECUTION"
        );
      }

      if (options.rpcError) {
        return {
          data: null,
          error: {
            message: "OFFLINE_DATABASE_REJECTION",
          },
        };
      }

      return {
        data: saved,
        error: null,
      };
    },
  };

  const mockedModules = {
    "next/server": {
      NextResponse: {
        json(body, options) {
          return Response.json(body, options);
        },
      },
    },

    "node:crypto": require("node:crypto"),

    "@supabase/supabase-js": {
      createClient() {
        calls.client += 1;
        return database;
      },
    },

    "@/lib/actions": {
      async calculateDraftPredictions(
        raceId,
        secret
      ) {
        calls.calculation += 1;

        assert.equal(raceId, RACE_ID);
        assert.equal(secret, SECRET);

        if (options.calculationThrows) {
          throw new Error(
            "OFFLINE_CALCULATION_REJECTION"
          );
        }

        return calculation;
      },
    },
  };

  const module = { exports: {} };

  const sandbox = {
    module,
    exports: module.exports,

    require(name) {
      if (
        !Object.prototype.hasOwnProperty.call(
          mockedModules,
          name
        )
      ) {
        throw new Error(
          `Unexpected module: ${name}`
        );
      }

      return mockedModules[name];
    },

    process: {
      env: {
        SMARTPUNT_V1_AUTOMATION_SECRET: SECRET,

        SMARTPUNT_V1_DRAFT_PREPARATION:
          "enabled",

        SMARTPUNT_V1_DRAFT_EXECUTION:
          "enabled",

        NEXT_PUBLIC_SUPABASE_URL:
          "https://fmjzbtnvusbzmdwxzxlu.supabase.co",

        SUPABASE_SERVICE_ROLE_KEY:
          "offline-test-placeholder",

        ...options.env,
      },
    },

    console: {
      info() {},
      error() {},
      warn() {},
      log() {},
    },
  };

  vm.runInNewContext(compiled, sandbox, {
    filename: routePath,
  });

  async function request(
    body,
    secret = SECRET
  ) {
    const response = await module.exports.POST(
      new Request(
        "https://offline.invalid/draft-preparation",
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${secret}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        }
      )
    );

    return {
      status: response.status,
      body: await response.json(),
    };
  }

  return {
    calls,
    request,
    calculation,
  };
}

function assertNoExecution(endpoint) {
  assert.equal(endpoint.calls.rpc, 0);
}

function assertNoCalculation(endpoint) {
  assert.equal(endpoint.calls.calculation, 0);
  assert.equal(endpoint.calls.rpc, 0);
}

test("Rejects incorrect automation secret", async () => {
  const endpoint = createEndpoint();

  const result = await endpoint.request(
    PREVIEW,
    "incorrect-secret"
  );

  assert.equal(result.status, 401);
  assertNoCalculation(endpoint);
});

test("Rejects missing server secret", async () => {
  const endpoint = createEndpoint({
    env: {
      SMARTPUNT_V1_AUTOMATION_SECRET: "",
    },
  });

  const result = await endpoint.request(PREVIEW);

  assert.equal(result.status, 401);
  assertNoCalculation(endpoint);
});

test("Preparation disabled by default", async () => {
  const endpoint = createEndpoint({
    env: {
      SMARTPUNT_V1_DRAFT_PREPARATION: undefined,
    },
  });

  const result = await endpoint.request(PREVIEW);

  assert.equal(result.status, 503);

  assert.equal(
    result.body.status,
    "PREPARATION_NOT_ACTIVATED"
  );

  assertNoCalculation(endpoint);
});

test("Execution requires separate activation", async () => {
  const endpoint = createEndpoint({
    env: {
      SMARTPUNT_V1_DRAFT_EXECUTION: undefined,
    },
  });

  const result = await endpoint.request(EXECUTE);

  assert.equal(result.status, 503);

  assert.equal(
    result.body.status,
    "EXECUTION_NOT_ACTIVATED"
  );

  assertNoCalculation(endpoint);
});

test("Rejects incorrect database configuration", async () => {
  const endpoint = createEndpoint({
    env: {
      NEXT_PUBLIC_SUPABASE_URL:
        "https://incorrect.supabase.co",
    },
  });

  const result = await endpoint.request(PREVIEW);

  assert.equal(result.status, 503);
  assert.equal(endpoint.calls.client, 0);
  assertNoCalculation(endpoint);
});

for (const [name, body] of [
  [
    "Invalid race ID",
    { ...PREVIEW, raceId: -1 },
  ],
  [
    "Invalid operation",
    { ...PREVIEW, mode: "publish" },
  ],
  [
    "Unexpected request field",
    { ...PREVIEW, publish: true },
  ],
  [
    "Missing execution approval",
    {
      mode: "draft_execute",
      raceId: RACE_ID,
    },
  ],
  [
    "Invalid scoring fingerprint",
    {
      ...EXECUTE,
      expectedScoringFingerprint: "invalid",
    },
  ],
  [
    "Invalid prediction fingerprint",
    {
      ...EXECUTE,
      expectedPredictionStateFingerprint:
        "invalid",
    },
  ],
  [
    "Invalid scheduled start",
    {
      ...EXECUTE,
      expectedScheduledStart: "invalid",
    },
  ],
  [
    "Commenced approved race",
    {
      ...EXECUTE,
      expectedScheduledStart:
        "2000-01-01T00:00:00Z",
    },
  ],
  [
    "Invalid approved runner count",
    {
      ...EXECUTE,
      expectedActiveRunners: 1,
    },
  ],
]) {
  test(`Rejects ${name}`, async () => {
    const endpoint = createEndpoint();

    const result = await endpoint.request(body);

    assert.equal(result.status, 400);
    assertNoCalculation(endpoint);
  });
}

test("Successful preview performs no save", async () => {
  const endpoint = createEndpoint({
    env: {
      SMARTPUNT_V1_DRAFT_EXECUTION: undefined,
    },
  });

  const result = await endpoint.request(PREVIEW);

  assert.equal(result.status, 200);

  assert.equal(
    result.body.status,
    "DRAFT_PREVIEW_READY"
  );

  assert.equal(result.body.active_runners, 2);
  assert.equal(result.body.calculator_predictions, 2);
  assert.equal(result.body.power_predictions, 2);

  assert.equal(result.body.database_writes, 0);
  assert.equal(result.body.calculator_released, false);
  assert.equal(result.body.publication_authorised, false);
  assert.equal(result.body.execution_authorised, false);
  assert.equal(result.body.reconciliation_required, false);

  assert.equal(endpoint.calls.calculation, 1);
  assertNoExecution(endpoint);
});

test("Calculation rejection prevents saving", async () => {
  const endpoint = createEndpoint({
    calculationThrows: true,
  });

  const result = await endpoint.request(EXECUTE);

  assert.equal(result.status, 409);
  assert.equal(result.body.execution_attempted, false);
  assert.equal(result.body.reconciliation_required, false);
  assertNoExecution(endpoint);
});

for (const [name, calculation] of [
  [
    "Incorrect race identity",
    { raceId: 999 },
  ],
  [
    "Unapproved scoring version",
    { scoringVersion: "v9.9" },
  ],
  [
    "Unexpected database writes",
    { database_writes: 1 },
  ],
  [
    "Released Calculator",
    { calculator_released: true },
  ],
  [
    "Publication authorisation",
    { publication_authorised: true },
  ],
  [
    "Unexpected execution authorisation",
    { execution_authorised: true },
  ],
  [
    "Incomplete Calculator coverage",
    { calculator_coverage_matches: false },
  ],
  [
    "Incomplete Power Rating coverage",
    { power_coverage_matches: false },
  ],
  [
    "Missing Calculator predictions",
    { calculatorPredictions: [] },
  ],
  [
    "Missing Power Rating predictions",
    { powerRatingPredictions: [] },
  ],
  [
    "Expired calculation schedule",
    {
      scheduled_start_utc:
        "2000-01-01T00:00:00Z",
    },
  ],
  [
    "Invalid Calculator condition metadata",
    {
      calculatorPredictions: [
        {
          audit_json: {
            sections: {
              condition: {
                details: ["Track condition: Soft"],
              },
            },
          },
        },
        {
          audit_json: {
            sections: {
              condition: {
                details: ["Track condition: Good"],
              },
            },
          },
        },
      ],
    },
  ],
]) {
  test(`Blocks ${name}`, async () => {
    const endpoint = createEndpoint({
      calculation,
    });

    const result = await endpoint.request(EXECUTE);

    assert.equal(result.status, 409);
    assert.equal(result.body.execution_attempted, false);
    assert.equal(result.body.publication_authorised, false);
    assertNoExecution(endpoint);
  });
}

for (const [name, changes] of [
  [
    "Changed scoring fingerprint",
    {
      expectedScoringFingerprint:
        "d".repeat(32),
    },
  ],
  [
    "Changed prediction state",
    {
      expectedPredictionStateFingerprint:
        "d".repeat(32),
    },
  ],
  [
    "Changed scheduled start",
    {
      expectedScheduledStart: new Date(
        Date.parse(START) + 60000
      ).toISOString(),
    },
  ],
  [
    "Changed active runner count",
    { expectedActiveRunners: 3 },
  ],
]) {
  test(`Blocks ${name}`, async () => {
    const endpoint = createEndpoint();

    const result = await endpoint.request({
      ...EXECUTE,
      ...changes,
    });

    assert.equal(result.status, 409);

    assert.equal(
      result.body.status,
      "DRAFT_APPROVAL_CHANGED"
    );

    assert.equal(result.body.database_writes, 0);
    assert.equal(result.body.execution_attempted, false);

    assertNoExecution(endpoint);
  });
}

test("Approved execution calls only transactional writer", async () => {
  const endpoint = createEndpoint();

  const result = await endpoint.request(EXECUTE);

  assert.equal(result.status, 200);
  assert.equal(result.body.status, "PREPARED");
  assert.equal(result.body.race_status, "draft");

  assert.equal(result.body.calculator_released, false);
  assert.equal(result.body.publication_authorised, false);
  assert.equal(result.body.execution_authorised, true);
  assert.equal(result.body.reconciliation_required, false);

  assert.equal(
    result.body.previous_prediction_state_fingerprint,
    PREDICTIONS
  );

  assert.equal(
    result.body.prediction_state_fingerprint,
    SAVED
  );

  assert.equal(endpoint.calls.calculation, 1);
  assert.equal(endpoint.calls.rpc, 1);

  assert.equal(
    endpoint.calls.rpcName,
    "smartpunt_save_draft_predictions"
  );

  const parameters = endpoint.calls.rpcParameters;

  assert.equal(parameters.p_race_id, RACE_ID);
  assert.equal(parameters.p_expected_fingerprint, SCORING);
  assert.equal(parameters.p_expected_prediction_state, PREDICTIONS);
  assert.equal(parameters.p_scheduled_start, START);
  assert.equal(parameters.p_scoring_version, "v7.4");

  assert.deepEqual(
    parameters.p_calculator_predictions,
    endpoint.calculation.calculatorPredictions
  );

  assert.deepEqual(
    parameters.p_power_predictions,
    endpoint.calculation.powerRatingPredictions
  );

  assert.equal(Object.keys(parameters).length, 7);
});

for (const [name, options] of [
  [
    "Database rejection",
    { rpcError: true },
  ],
  [
    "Ambiguous network failure",
    { rpcThrows: true },
  ],
  [
    "Unexpected published race",
    { saved: { race_status: "published" } },
  ],
  [
    "Unexpected Calculator release",
    { saved: { calculator_released: true } },
  ],
  [
    "Unexpected publication authorisation",
    { saved: { publication_authorised: true } },
  ],
  [
    "Incomplete saved Calculator predictions",
    { saved: { calculator_predictions: 1 } },
  ],
  [
    "Incomplete saved Power Rating predictions",
    { saved: { power_predictions: 1 } },
  ],
  [
    "Unchanged saved prediction state",
    {
      saved: {
        prediction_state_fingerprint: PREDICTIONS,
      },
    },
  ],
  [
    "Incorrect saved race identity",
    { saved: { race_id: 999 } },
  ],
  [
    "Incorrect saved track condition",
    { saved: { track_condition: "Soft" } },
  ],
]) {
  test(`Requires reconciliation after ${name}`, async () => {
    const endpoint = createEndpoint(options);

    const result = await endpoint.request(EXECUTE);

    assert.equal(result.status, 500);
    assert.equal(result.body.success, false);
    assert.equal(result.body.status, "REVIEW_REQUIRED");

    assert.equal(result.body.execution_attempted, true);
    assert.equal(result.body.reconciliation_required, true);
    assert.equal(result.body.publication_authorised, false);

    assert.equal(endpoint.calls.rpc, 1);
  });
  const CAPTURE_ENV = {
  SMARTPUNT_V1_DRAFT_SCORING_CAPTURE_RACE_ID: String(RACE_ID),
};

test("Capture pilot preview never saves or exposes inputs", async () => {
  const endpoint = createEndpoint({ env: CAPTURE_ENV });
  const result = await endpoint.request(PREVIEW);
  assert.equal(result.status, 200);
  assertNoExecution(endpoint);
  assert.equal(result.body.scoringCapture, undefined);
  assert.equal(result.body.scoringInputs, undefined);
});

test("Pilot saves predictions and exact capture in one RPC", async () => {
  const endpoint = createEndpoint({ env: CAPTURE_ENV });
  const result = await endpoint.request(EXECUTE);
  assert.equal(result.status, 200);
  assert.equal(result.body.status, "PREPARED");
  assert.equal(endpoint.calls.rpc, 1);
  assert.equal(
    endpoint.calls.rpcName,
    "smartpunt_save_predictions_with_scoring_inputs"
  );

  const p = endpoint.calls.rpcParameters;
  const c = endpoint.calculation;

  assert.equal(Object.keys(p).length, 12);
  assert.equal(p.p_capture_source, "draft_preparation");
  assert.equal(p.p_race_id, RACE_ID);
  assert.equal(p.p_expected_scoring_fingerprint, SCORING);
  assert.equal(p.p_expected_prediction_state_fingerprint, PREDICTIONS);
  assert.equal(p.p_scheduled_start, START);
  assert.equal(p.p_scoring_version, "v7.4");
  assert.equal(p.p_calculated_at, c.calculatedAt);
  assert.deepEqual(
    p.p_scoring_inputs,
    c.scoringCapture.scoringInputs
  );
  assert.deepEqual(
    p.p_original_field,
    c.scoringCapture.originalField
  );
  assert.deepEqual(
    p.p_calculator_predictions,
    c.calculatorPredictions
  );
  assert.deepEqual(
    p.p_power_predictions,
    c.powerRatingPredictions
  );
  assert.equal(p.p_expected_audit_ids, null);
  assert.equal(result.body.scoringCapture, undefined);
});

test("Non-pilot race retains the original writer", async () => {
  const endpoint = createEndpoint({
    env: {
      SMARTPUNT_V1_DRAFT_SCORING_CAPTURE_RACE_ID: "999999",
    },
  });

  const result = await endpoint.request(EXECUTE);

  assert.equal(result.status, 200);
  assert.equal(endpoint.calls.rpc, 1);
  assert.equal(
    endpoint.calls.rpcName,
    "smartpunt_save_draft_predictions"
  );
});

for (const [name, calculation] of [
  ["Missing capture", { scoringCapture: null }],
  ["Invalid timestamp", { calculatedAt: "invalid" }],
  ["Post-start timestamp", { calculatedAt: START }],
]) {
  test("Capture pilot rejects " + name, async () => {
    const endpoint = createEndpoint({
      env: CAPTURE_ENV,
      calculation,
    });

    const result = await endpoint.request(EXECUTE);

    assert.equal(result.status, 409);
    assert.equal(result.body.execution_attempted, false);
    assertNoExecution(endpoint);
  });
}

for (const [name, options] of [
  [
    "Rejected database save",
    { rpcError: true },
  ],
  [
    "Missing capture proof",
    { saved: { scoring_inputs_captured: false } },
  ],
  [
    "Incorrect capture source",
    { saved: { capture_source: "manual_refresh" } },
  ],
  [
    "Invalid capture ID",
    { saved: { scoring_input_capture_id: 0 } },
  ],
  [
    "Incorrect captured state",
    {
      saved: {
        captured_prediction_fingerprint: SCORING,
      },
    },
  ],
]) {
  test(
    "Capture pilot requires reconciliation: " + name,
    async () => {
      const endpoint = createEndpoint({
        env: CAPTURE_ENV,
        ...options,
      });

      const result = await endpoint.request(EXECUTE);

      assert.equal(result.status, 500);
      assert.equal(result.body.reconciliation_required, true);
      assert.equal(endpoint.calls.rpc, 1);
      assert.equal(
        endpoint.calls.rpcName,
        "smartpunt_save_predictions_with_scoring_inputs"
      );
    }
  );
}
}
