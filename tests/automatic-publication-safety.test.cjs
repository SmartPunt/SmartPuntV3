const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");

const routePath = path.join(
  __dirname,
  "../app/api/internal/punting-form-publication/route.ts"
);

const compiled = ts.transpileModule(
  fs.readFileSync(routePath, "utf8"),
  {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }
).outputText;

const SECRET =
  "offline-automatic-publication-test-secret";

const MEETING_ID = 1615;
const PF_MEETING_ID = "245125";

const MEETING_FINGERPRINT = "a".repeat(32);
const SCHEDULE_FINGERPRINT = "b".repeat(64);

const START = new Date(
  Date.now() + 86400000
).toISOString();

const SECOND_START = new Date(
  Date.parse(START) + 2100000
).toISOString();

const MEETING_DATE = START.slice(0, 10);

const RACE_IDS = [12010, 12011];

const RACE_SCHEDULES = [
  {
    race_id: 12010,
    scheduled_start: START,
  },
  {
    race_id: 12011,
    scheduled_start: SECOND_START,
  },
];

const PREVIEW = {
  mode: "publication_preview",
  meetingId: MEETING_ID,
};

const EXECUTE = {
  mode: "publication_execute",
  meetingId: MEETING_ID,
  expectedMeetingFingerprint:
    MEETING_FINGERPRINT,
  expectedScheduleFingerprint:
    SCHEDULE_FINGERPRINT,
};

function createEndpoint(options = {}) {
  const calls = {
    client: 0,
    ledger: 0,
    schedule: 0,
    validation: 0,
    publication: 0,
    publicationParameters: null,
  };

  const schedule = {
    status: "MEETING_SCHEDULE_VERIFIED",
    meeting_id: MEETING_ID,
    meeting_date: MEETING_DATE,
    pf_meeting_id: PF_MEETING_ID,
    track_condition: "Good",
    race_count: 2,
    provider_race_count: 2,
    race_ids: RACE_IDS,
    race_schedules: RACE_SCHEDULES,

    race_mappings: [
      {
        race_id: 12010,
        race_number: 1,
        pf_race_id: "999991",
        scheduled_start: START,
      },
      {
        race_id: 12011,
        race_number: 2,
        pf_race_id: "999992",
        scheduled_start: SECOND_START,
      },
    ],

    earliest_scheduled_start: START,
    schedule_fingerprint:
      SCHEDULE_FINGERPRINT,

    complete_race_coverage: true,
    database_writes: 0,
    calculator_recalculations: 0,
    publication_authorised: false,
    execution_authorised: false,

    ...options.schedule,
  };

  const raceValidations = RACE_SCHEDULES.map(
    (race) => ({
      status: "PASS",
      race_id: race.race_id,
      meeting_id: MEETING_ID,
      meeting_date: MEETING_DATE,
      race_status: "draft",
      scoring_version: "v7.4",
      track_condition: "Good",
      scheduled_start: race.scheduled_start,

      active_runners: 2,
      calculator_predictions: 2,
      power_predictions: 2,

      preparation_verified: true,
      calculator_released: false,
      publication_authorised: false,
      database_writes: 0,
      calculator_recalculations: 0,
    })
  );

  const validation = {
    status: "PASS",
    meeting_id: MEETING_ID,
    meeting_date: MEETING_DATE,
    scoring_version: "v7.4",

    race_count: 2,
    validated_races: 2,

    active_runners: 4,
    calculator_predictions: 4,
    power_predictions: 4,

    meeting_preparation_fingerprint:
      MEETING_FINGERPRINT,

    earliest_scheduled_start: START,

    race_validations: raceValidations,

    meeting_preparation_verified: true,
    calculator_released: false,
    publication_authorised: false,
    database_writes: 0,
    calculator_recalculations: 0,

    ...options.validation,
  };

  const publishedAt =
    new Date().toISOString();

  const published = {
    status: "PUBLISHED",
    publication_id: 1,
    meeting_id: MEETING_ID,
    meeting_date: MEETING_DATE,
    scoring_version: "v7.4",

    meeting_preparation_fingerprint:
      MEETING_FINGERPRINT,

    race_ids: RACE_IDS,
    published_races: 2,

    active_runners: 4,
    calculator_predictions: 4,
    power_predictions: 4,

    published_at: publishedAt,
    calculator_released_at: publishedAt,

    calculator_released: true,
    publication_authorised: true,
    calculator_recalculations: 0,
    prediction_records_modified: 0,

    notification_status: "pending",
    vault_status: "pending",
    tip_evolution_status: "pending",
    cache_revalidation_status: "pending",

    post_publication_processing_required: true,

    ...options.published,
  };

  const database = {
    from(table) {
      assert.equal(
        table,
        "smartpunt_automatic_publication_audit"
      );

      calls.ledger += 1;

      return {
        select() {
          return this;
        },

        eq(field, value) {
          assert.equal(
            field,
            "smartpunt_meeting_id"
          );

          assert.equal(value, MEETING_ID);

          return this;
        },

        async maybeSingle() {
          return {
            data:
              options.existingPublication ??
              null,

            error: options.ledgerError
              ? { message: "LEDGER_READ_FAILED" }
              : null,
          };
        },
      };
    },

    async rpc(name, parameters) {
      if (
        name ===
        "smartpunt_validate_prepared_meeting"
      ) {
        calls.validation += 1;

        assert.equal(
          parameters.p_meeting_id,
          MEETING_ID
        );

        assert.deepEqual(
          parameters.p_race_schedules,
          RACE_SCHEDULES
        );

        return {
          data: options.validationError
            ? null
            : validation,

          error: options.validationError
            ? {
                message:
                  "MEETING_VALIDATION_FAILED",
              }
            : null,
        };
      }

      assert.equal(
        name,
        "smartpunt_publish_prepared_meeting"
      );

      calls.publication += 1;
      calls.publicationParameters =
        parameters;

      if (options.publicationThrows) {
        throw new Error(
          "AMBIGUOUS_PUBLICATION_OUTCOME"
        );
      }

      return {
        data: options.publicationError
          ? null
          : published,

        error: options.publicationError
          ? { message: "PUBLICATION_FAILED" }
          : null,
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

    "@/lib/punting-form-meeting-schedule": {
      async resolvePuntingFormMeetingSchedule(
        client,
        meetingId
      ) {
        calls.schedule += 1;

        assert.equal(client, database);
        assert.equal(meetingId, MEETING_ID);

        if (options.scheduleThrows) {
          throw new Error(
            "SCHEDULE_VERIFICATION_FAILED"
          );
        }

        if (calls.schedule > 1) {
          return {
            ...schedule,
            ...options.finalSchedule,
          };
        }

        return schedule;
      },
    },
  };

  const module = { exports: {} };

  vm.runInNewContext(
    compiled,
    {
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
          SMARTPUNT_V1_AUTOMATION_SECRET:
            SECRET,

          SMARTPUNT_V1_PUBLICATION_PREVIEW:
            "enabled",

          SMARTPUNT_V1_PUBLICATION_EXECUTION:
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
    },
    { filename: routePath }
  );

  async function request(
    body,
    secret = SECRET
  ) {
    const headers = {
      "content-type": "application/json",
    };

    if (secret !== null) {
      headers.authorization =
        `Bearer ${secret}`;
    }

    const response = await module.exports.POST(
      new Request(
        "https://offline.invalid/publication",
        {
          method: "POST",
          headers,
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
    raceValidations,
  };
}

function assertNoPublication(endpoint) {
  assert.equal(
    endpoint.calls.publication,
    0
  );
}

function assertNoDatabaseAccess(endpoint) {
  assert.equal(endpoint.calls.client, 0);
  assert.equal(endpoint.calls.ledger, 0);
  assert.equal(endpoint.calls.schedule, 0);
  assert.equal(endpoint.calls.validation, 0);

  assertNoPublication(endpoint);
}

// Authentication.

for (const [name, secret] of [
  ["Incorrect automation secret", "incorrect"],
  ["Missing authorization header", null],
]) {
  test(name, async () => {
    const endpoint = createEndpoint();

    const result = await endpoint.request(
      PREVIEW,
      secret
    );

    assert.equal(result.status, 401);
    assertNoDatabaseAccess(endpoint);
  });
}

test("Missing server secret", async () => {
  const endpoint = createEndpoint({
    env: {
      SMARTPUNT_V1_AUTOMATION_SECRET:
        undefined,
    },
  });

  const result =
    await endpoint.request(PREVIEW);

  assert.equal(result.status, 401);
  assertNoDatabaseAccess(endpoint);
});

// Activation and database protection.

for (const [name, env, body, status] of [
  [
    "Preview disabled by default",
    {
      SMARTPUNT_V1_PUBLICATION_PREVIEW:
        undefined,
    },
    PREVIEW,
    503,
  ],
  [
    "Execution disabled by default",
    {
      SMARTPUNT_V1_PUBLICATION_EXECUTION:
        undefined,
    },
    EXECUTE,
    503,
  ],
  [
    "Invalid production database",
    {
      NEXT_PUBLIC_SUPABASE_URL:
        "https://incorrect.supabase.co",
    },
    PREVIEW,
    503,
  ],
  [
    "Missing service role key",
    {
      SUPABASE_SERVICE_ROLE_KEY:
        undefined,
    },
    PREVIEW,
    503,
  ],
  [
    "Invalid controlled meeting configuration",
    {
      SMARTPUNT_V1_CONTROLLED_PUBLICATION_MEETING_ID:
        "invalid",
    },
    EXECUTE,
    503,
  ],
  [
    "Meeting outside controlled approval",
    {
      SMARTPUNT_V1_CONTROLLED_PUBLICATION_MEETING_ID:
        "9999",
    },
    EXECUTE,
    403,
  ],
]) {
  test(name, async () => {
    const endpoint = createEndpoint({
      env,
    });

    const result =
      await endpoint.request(body);

    assert.equal(result.status, status);
    assertNoDatabaseAccess(endpoint);
  });
}

// Request validation.

for (const [name, body] of [
  [
    "Invalid meeting ID",
    { ...PREVIEW, meetingId: -1 },
  ],
  [
    "Invalid operation",
    { ...PREVIEW, mode: "publish" },
  ],
  [
    "Unexpected request field",
    { ...PREVIEW, force: true },
  ],
  [
    "Missing execution approval",
    {
      mode: "publication_execute",
      meetingId: MEETING_ID,
    },
  ],
  [
    "Invalid meeting fingerprint",
    {
      ...EXECUTE,
      expectedMeetingFingerprint:
        "invalid",
    },
  ],
  [
    "Invalid schedule fingerprint",
    {
      ...EXECUTE,
      expectedScheduleFingerprint:
        "invalid",
    },
  ],
  [
    "Caller supplied race schedules",
    {
      ...EXECUTE,
      raceSchedules: RACE_SCHEDULES,
    },
  ],
]) {
  test(name, async () => {
    const endpoint = createEndpoint();

    const result =
      await endpoint.request(body);

    assert.equal(result.status, 400);
    assertNoDatabaseAccess(endpoint);
  });
}

// Successful read-only preview.

test("Preview never calls publication writer", async () => {
  const endpoint = createEndpoint({
    env: {
      SMARTPUNT_V1_PUBLICATION_EXECUTION:
        undefined,
    },
  });

  const result =
    await endpoint.request(PREVIEW);

  assert.equal(result.status, 200);

  assert.equal(
    result.body.status,
    "PUBLICATION_PREVIEW_READY"
  );

  assert.equal(result.body.race_count, 2);
  assert.equal(result.body.active_runners, 4);

  assert.equal(
    result.body.calculator_predictions,
    4
  );

  assert.equal(
    result.body.power_predictions,
    4
  );

  assert.equal(
    result.body.meeting_preparation_fingerprint,
    MEETING_FINGERPRINT
  );

  assert.equal(
    result.body.schedule_fingerprint,
    SCHEDULE_FINGERPRINT
  );

  assert.equal(result.body.database_writes, 0);
  assert.equal(result.body.calculator_released, false);
  assert.equal(result.body.publication_authorised, false);
  assert.equal(result.body.execution_attempted, false);

  assert.equal(endpoint.calls.schedule, 2);
  assert.equal(endpoint.calls.validation, 1);

  assertNoPublication(endpoint);
});

// Schedule rejection.

for (const [name, options] of [
  [
    "Schedule resolver failure",
    { scheduleThrows: true },
  ],
  [
    "Incorrect schedule meeting identity",
    { schedule: { meeting_id: 999 } },
  ],
  [
    "Incomplete provider coverage",
    {
      schedule: {
        complete_race_coverage: false,
      },
    },
  ],
  [
    "Missing provider race",
    {
      schedule: {
        provider_race_count: 1,
      },
    },
  ],
  [
    "Unexpected additional provider race",
    {
      schedule: {
        provider_race_count: 3,
      },
    },
  ],
  [
    "Missing local race schedule",
    {
      schedule: {
        race_schedules: [],
      },
    },
  ],
  [
    "Commenced meeting",
    {
      schedule: {
        earliest_scheduled_start:
          "2000-01-01T00:00:00Z",
      },
    },
  ],
  [
    "Unexpected schedule writes",
    {
      schedule: {
        database_writes: 1,
      },
    },
  ],
  [
    "Unexpected schedule authorisation",
    {
      schedule: {
        publication_authorised: true,
      },
    },
  ],
  [
    "Changed final schedule fingerprint",
    {
      finalSchedule: {
        schedule_fingerprint:
          "c".repeat(64),
      },
    },
  ],
  [
    "Changed final race identities",
    {
      finalSchedule: {
        race_ids: [12010, 99999],
      },
    },
  ],
]) {
  test(name, async () => {
    const endpoint = createEndpoint(options);

    const result =
      await endpoint.request(EXECUTE);

    assert.equal(result.status, 409);
    assert.equal(
      result.body.execution_attempted,
      false
    );

    assertNoPublication(endpoint);
  });
}

// Independent database validation.

for (const [name, options] of [
  [
    "Database validation failure",
    { validationError: true },
  ],
  [
    "Incorrect validated meeting",
    { validation: { meeting_id: 999 } },
  ],
  [
    "Unapproved scoring version",
    {
      validation: {
        scoring_version: "v9.9",
      },
    },
  ],
  [
    "Incomplete meeting validation",
    {
      validation: {
        meeting_preparation_verified:
          false,
      },
    },
  ],
  [
    "Incomplete validated race coverage",
    {
      validation: {
        validated_races: 1,
      },
    },
  ],
  [
    "Incomplete Calculator coverage",
    {
      validation: {
        calculator_predictions: 3,
      },
    },
  ],
  [
    "Incomplete Power Rating coverage",
    {
      validation: {
        power_predictions: 3,
      },
    },
  ],
  [
    "Unexpected Calculator release",
    {
      validation: {
        calculator_released: true,
      },
    },
  ],
  [
    "Unexpected validation recalculation",
    {
      validation: {
        calculator_recalculations: 1,
      },
    },
  ],
  [
    "Unexpected validation writes",
    {
      validation: {
        database_writes: 1,
      },
    },
  ],
  [
    "Missing individual race validation",
    {
      validation: {
        race_validations: [],
      },
    },
  ],
]) {
  test(name, async () => {
    const endpoint = createEndpoint(options);

    const result =
      await endpoint.request(EXECUTE);

    assert.equal(result.status, 409);

    assert.equal(
      result.body.execution_attempted,
      false
    );

    assertNoPublication(endpoint);
  });
}

// Individual race validation.

for (const [name, change] of [
  [
    "Incorrect individual race identity",
    { race_id: 99999 },
  ],
  [
    "Duplicate individual race identity",
    { race_id: 12010 },
  ],
  [
    "Incorrect individual condition",
    { track_condition: "Soft" },
  ],
  [
    "Individual race already published",
    { race_status: "published" },
  ],
  [
    "Individual preparation not verified",
    { preparation_verified: false },
  ],
  [
    "Incorrect individual schedule",
    { scheduled_start: START },
  ],
  [
    "Incomplete individual predictions",
    { calculator_predictions: 1 },
  ],
]) {
  test(name, async () => {
    const endpoint = createEndpoint();

    Object.assign(
      endpoint.raceValidations[1],
      change
    );

    const result =
      await endpoint.request(EXECUTE);

    assert.equal(result.status, 409);
    assertNoPublication(endpoint);
  });
}

// Approved fingerprints.

for (const [name, changes] of [
  [
    "Changed meeting preparation approval",
    {
      expectedMeetingFingerprint:
        "d".repeat(32),
    },
  ],
  [
    "Changed schedule approval",
    {
      expectedScheduleFingerprint:
        "d".repeat(64),
    },
  ],
]) {
  test(name, async () => {
    const endpoint = createEndpoint();

    const result = await endpoint.request({
      ...EXECUTE,
      ...changes,
    });

    assert.equal(result.status, 409);

    assert.equal(
      result.body.status,
      "PUBLICATION_APPROVAL_CHANGED"
    );

    assert.equal(result.body.database_writes, 0);

    assertNoPublication(endpoint);
  });
}

// Existing publication protection.

test("Existing publication requires reconciliation", async () => {
  const endpoint = createEndpoint({
    existingPublication: {
      id: 1,
      smartpunt_meeting_id: MEETING_ID,
      published_at: new Date().toISOString(),
      calculator_released_at:
        new Date().toISOString(),
    },
  });

  const result =
    await endpoint.request(EXECUTE);

  assert.equal(result.status, 409);

  assert.equal(
    result.body.status,
    "PUBLICATION_ALREADY_RECORDED"
  );

  assert.equal(
    result.body.reconciliation_required,
    true
  );

  assert.equal(endpoint.calls.schedule, 0);
  assertNoPublication(endpoint);
});

test("Publication ledger unavailable", async () => {
  const endpoint = createEndpoint({
    ledgerError: true,
  });

  const result =
    await endpoint.request(EXECUTE);

  assert.equal(result.status, 409);
  assert.equal(endpoint.calls.schedule, 0);

  assertNoPublication(endpoint);
});

// Successful controlled publication.

test("Approved execution calls transactional publication once", async () => {
  const endpoint = createEndpoint({
    env: {
      SMARTPUNT_V1_CONTROLLED_PUBLICATION_MEETING_ID:
        String(MEETING_ID),
    },
  });

  const result =
    await endpoint.request(EXECUTE);

  assert.equal(result.status, 200);
  assert.equal(result.body.status, "PUBLISHED");
  assert.equal(result.body.published_races, 2);

  assert.equal(result.body.calculator_released, true);
  assert.equal(result.body.publication_authorised, true);
  assert.equal(result.body.calculator_recalculations, 0);
  assert.equal(result.body.prediction_records_modified, 0);

  assert.equal(
    result.body.reconciliation_required,
    false
  );

  assert.equal(
    result.body.post_publication_processing_required,
    true
  );

  assert.equal(endpoint.calls.schedule, 2);
  assert.equal(endpoint.calls.validation, 1);
  assert.equal(endpoint.calls.publication, 1);

  const parameters =
    endpoint.calls.publicationParameters;

  assert.equal(
    parameters.p_meeting_id,
    MEETING_ID
  );

  assert.equal(
    parameters.p_expected_fingerprint,
    MEETING_FINGERPRINT
  );

  assert.deepEqual(
    parameters.p_race_schedules,
    RACE_SCHEDULES
  );

  assert.equal(
    Object.keys(parameters).length,
    3
  );
});

// Ambiguous or invalid execution outcomes.

for (const [name, options] of [
  [
    "Database publication rejection",
    { publicationError: true },
  ],
  [
    "Ambiguous network failure",
    { publicationThrows: true },
  ],
  [
    "Incorrect publication meeting",
    { published: { meeting_id: 999 } },
  ],
  [
    "Incomplete published race coverage",
    { published: { published_races: 1 } },
  ],
  [
    "Incorrect published race identities",
    {
      published: {
        race_ids: [12010, 99999],
      },
    },
  ],
  [
    "Incomplete published Calculator coverage",
    {
      published: {
        calculator_predictions: 3,
      },
    },
  ],
  [
    "Incomplete published Power Rating coverage",
    {
      published: {
        power_predictions: 3,
      },
    },
  ],
  [
    "Unexpected prediction modification",
    {
      published: {
        prediction_records_modified: 1,
      },
    },
  ],
  [
    "Unexpected recalculation",
    {
      published: {
        calculator_recalculations: 1,
      },
    },
  ],
  [
    "Calculator not released",
    {
      published: {
        calculator_released: false,
      },
    },
  ],
  [
    "Publication after commencement",
    {
      published: {
        published_at: START,
        calculator_released_at: START,
      },
    },
  ],
  [
    "Missing post-publication obligations",
    {
      published: {
        post_publication_processing_required:
          false,
      },
    },
  ],
]) {
  test(
    `Requires reconciliation after ${name}`,
    async () => {
      const endpoint = createEndpoint(options);

      const result =
        await endpoint.request(EXECUTE);

      assert.equal(result.status, 500);

      assert.equal(
        result.body.status,
        "REVIEW_REQUIRED"
      );

      assert.equal(
        result.body.execution_attempted,
        true
      );

      assert.equal(
        result.body.reconciliation_required,
        true
      );

      assert.equal(
        result.body.publication_outcome_unknown,
        true
      );

      assert.equal(
        endpoint.calls.publication,
        1
      );
    }
  );
}
