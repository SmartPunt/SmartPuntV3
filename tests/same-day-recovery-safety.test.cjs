const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");

const SECRET =
  "offline-recovery-test-secret-not-for-production";

const ACTOR =
  "38483769-6a52-4052-ab1a-07f7889e7011";

const NOW = Date.parse(
  "2026-12-23T00:00:00Z"
);

const TODAY = "2026-12-23";

class FixedDate extends Date {
  constructor(...args) {
    super(...(args.length ? args : [NOW]));
  }

  static now() {
    return NOW;
  }
}

const defaultEnv = {
  SMARTPUNT_V1_AUTOMATION_SECRET: SECRET,
  SMARTPUNT_V1_AUTOMATION_ACTOR_ID: ACTOR,
  SMARTPUNT_V1_AUTO_IMPORT: "enabled",
  SMARTPUNT_V1_SAME_DAY_RECOVERY: "enabled",

  NEXT_PUBLIC_SUPABASE_URL:
    "https://fmjzbtnvusbzmdwxzxlu.supabase.co",

  SUPABASE_SERVICE_ROLE_KEY:
    "offline-recovery-test-placeholder",
};

function loadFile(
  relativePath,
  mockedModules,
  env = {}
) {
  const filename = path.join(
    __dirname,
    "..",
    relativePath
  );

  const source = fs.readFileSync(
    filename,
    "utf8"
  );

  const compiled = ts.transpileModule(
    source,
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    }
  ).outputText;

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
          ...defaultEnv,
          ...env,
        },
      },

      Date: FixedDate,
      Error,
      URL,

      console: {
        info() {},
        log() {},
        warn() {},
        error() {},
      },
    },
    { filename }
  );

  return module.exports;
}

const approvedRequest = {
  mode: "import",
  meetingId: "245221",
  automatic: true,
  recovery: true,
  confirmation:
    "RECOVER_SAME_DAY_DRAFT_RACES_ONLY",
};

function createRoute(env = {}) {
  const calls = [];

  const route = loadFile(
    "app/api/internal/punting-form-import/route.ts",
    {
      "next/server": {
        NextResponse: {
          json: (body, options) =>
            Response.json(body, options),
        },
      },

      "node:crypto": require("node:crypto"),

      "@/app/admin/punting-form-import/import-core": {
        async processPuntingFormMeeting(...args) {
          calls.push(args);

          return {
            success: true,
            result: {
              status: "OFFLINE_TEST_ONLY",
            },
          };
        },
      },
    },
    env
  );

  async function request(
    body,
    secret = SECRET
  ) {
    const response = await route.POST(
      new Request(
        "https://offline.invalid/recovery",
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

  return { request, calls };
}

// --------------------------------------------------
// HTTP route safety tests
// --------------------------------------------------

const routeRefusals = [
  {
    name: "Incorrect automation secret rejected",
    secret: "incorrect-secret",
    status: 401,
  },
  {
    name: "Invalid recovery flag rejected",
    body: { recovery: "true" },
    status: 400,
  },
  {
    name: "Manual recovery request rejected",
    body: { automatic: false },
    status: 400,
  },
  {
    name: "Recovery disabled by default",
    env: {
      SMARTPUNT_V1_SAME_DAY_RECOVERY: "",
    },
    status: 503,
  },
  {
    name: "Disabled global import blocks recovery",
    env: {
      SMARTPUNT_V1_AUTO_IMPORT: "disabled",
    },
    status: 503,
  },
  {
    name: "Controlled import conflicts with recovery",
    env: {
      SMARTPUNT_V1_CONTROLLED_MEETING_ID:
        "245221",
    },
    status: 503,
  },
  {
    name: "Normal import confirmation cannot recover",
    body: {
      confirmation:
        "CREATE_DRAFT_RACES_ONLY",
    },
    status: 400,
  },
  {
    name: "Recovery confirmation cannot authorise normal import",
    body: { recovery: false },
    status: 400,
  },
  {
    name: "Missing automation actor rejected",
    env: {
      SMARTPUNT_V1_AUTOMATION_ACTOR_ID: "",
    },
    status: 503,
  },
];

for (const item of routeRefusals) {
  test(item.name, async () => {
    const endpoint = createRoute(item.env);

    const result = await endpoint.request(
      {
        ...approvedRequest,
        ...item.body,
      },
      item.secret ?? SECRET
    );

    assert.equal(
      result.status,
      item.status
    );

    assert.equal(
      endpoint.calls.length,
      0
    );

    assert.equal(
      result.body.success,
      false
    );
  });
}

test(
  "Recovery preview allowed without execution activation",
  async () => {
    const endpoint = createRoute({
      SMARTPUNT_V1_SAME_DAY_RECOVERY: "",
    });

    const result = await endpoint.request({
      ...approvedRequest,
      mode: "validate",
    });

    assert.equal(result.status, 200);

    assert.equal(
      result.body.automation_mode,
      "SAME_DAY_RECOVERY_VALIDATION_ONLY"
    );

    assert.equal(endpoint.calls.length, 1);
    assert.equal(endpoint.calls[0][1], true);
    assert.equal(endpoint.calls[0][7], true);
  }
);

test(
  "Activated recovery reaches dedicated import mode",
  async () => {
    const endpoint = createRoute();

    const result = await endpoint.request(
      approvedRequest
    );

    assert.equal(result.status, 200);

    assert.equal(
      result.body.automation_mode,
      "SAME_DAY_RECOVERY_DRAFT_IMPORT"
    );

    assert.equal(endpoint.calls.length, 1);
    assert.equal(endpoint.calls[0][1], false);
    assert.equal(endpoint.calls[0][7], true);
  }
);

test(
  "Normal automatic import contract remains unchanged",
  async () => {
    const endpoint = createRoute({
      SMARTPUNT_V1_SAME_DAY_RECOVERY: "",
    });

    const result = await endpoint.request({
      mode: "import",
      meetingId: "245221",
      automatic: true,
      confirmation:
        "CREATE_DRAFT_RACES_ONLY",
    });

    assert.equal(result.status, 200);

    assert.equal(
      result.body.automation_mode,
      "CONTROLLED_DRAFT_IMPORT"
    );

    assert.equal(endpoint.calls.length, 1);
    assert.equal(endpoint.calls[0][7], false);
  }
);

// --------------------------------------------------
// Real import core with mocked V2 and database
// --------------------------------------------------

function fixture() {
  return {
    meetingDate: TODAY,
    country: "AUS",
    provisional: false,

    scratchesCollected:
      "2026-12-22T23:55:00Z",

    conditionsCollected:
      "2026-12-22T23:55:00Z",

    races: [
      {
        race_id: "100",
        meeting_id: "245221",
        race_number: 1,
        start_time_utc:
          "2026-12-23T01:00:00Z",
      },
      {
        race_id: "101",
        meeting_id: "245221",
        race_number: 2,
        start_time_utc:
          "2026-12-23T02:00:00Z",
      },
    ],

    runners: [
      {
        race_id: "100",
        runner_id: "10",
        tab_number: 1,
        horse_name: "Test Horse A",
      },
      {
        race_id: "101",
        runner_id: "11",
        tab_number: 1,
        horse_name: "Test Horse B",
      },
    ],

    fields: {
      endpoint: "fields",
      meeting_id: "245221",

      saved_at_utc:
        "2026-12-22T23:50:00Z",

      raw_response: {
        statusCode: 200,

        payLoad: {
          meetingId: "245221",

          races: [
            {
              raceId: "100",
              number: 1,

              startTimeUTC:
                "12/23/2026 1:00:00 AM",

              runners: [
                {
                  runnerId: "10",
                  tabNo: 1,
                  name: "Test Horse A",
                },
              ],
            },

            {
              raceId: "101",
              number: 2,

              startTimeUTC:
                "12/23/2026 2:00:00 AM",

              runners: [
                {
                  runnerId: "11",
                  tabNo: 1,
                  name: "Test Horse B",
                },
              ],
            },
          ],
        },
      },
    },
  };
}

function createCore(f, env = {}) {
  const calls = {
    rpc: [],
    revalidation: 0,
    fields: 0,
  };

  const recoveryEvidence = loadFile(
    "app/admin/punting-form-import/recovery-evidence.ts",
    {}
  );

  const core = loadFile(
    "app/admin/punting-form-import/import-core.ts",
    {
      "server-only": {},

      "@supabase/supabase-js": {
        createClient() {
          return {
            async rpc(name, payload) {
              calls.rpc.push({
                name,
                payload,
              });

              return {
                data: {
                  status: "OFFLINE_TEST_ONLY",
                },
                error: null,
              };
            },
          };
        },
      },

      "next/cache": {
        revalidatePath() {
          calls.revalidation += 1;
        },
      },

      "@/lib/v2-explorer": {
        async v2Rows(table, options) {

          if (table === "meetings") {
            return [
              {
                meeting_id: "245221",
                meeting_date: f.meetingDate,
                country: f.country,

                raw_record: {
                  tabMeeting: true,
                  isBarrierTrial: false,
                  isJumps: false,
                },
              },
            ];
          }

          if (table === "races") {
            return f.races;
          }

          if (table === "runners") {
            return f.runners.filter(
              r =>
                r.race_id ===
                options.filters.race_id
            );
          }

          if (
            table ===
            "api_response_snapshots"
          ) {
            if (
              options.filters.endpoint ===
              "fields"
            ) {
              calls.fields += 1;

              assert.equal(
                options.filters.meeting_id,
                "245221"
              );

              return f.fields
                ? [f.fields]
                : [];
            }

            if (
              ["scratchings", "conditions"]
                .includes(
                  options.filters.endpoint
                )
            ) {
              return [{}];
            }
          }

          throw new Error(
            `Unexpected V2 read: ${table}`
          );
        },
      },

      "./translate": {
        translateMeetingWithFormEvidence(
          meeting,
          races,
          runners
        ) {
          return {
            blockers: [],

            meeting: {
              provider_meeting_id: "245221",
              meeting_name: "Offline Test",
              meeting_date:
                meeting.meeting_date,
            },

            races: races.map(race => {
              const entries = runners.filter(
                runner =>
                  runner.race_id ===
                  race.race_id
              );

              return {
                race: {
                  provider_race_id:
                    race.race_id,

                  race_number:
                    race.race_number,

                  race_name:
                    "Offline Test Race",

                  distance_m: 1200,
                },

                runners_json_preview:
                  entries.map(runner => ({
                    horse_name:
                      runner.horse_name,

                    runner_number:
                      runner.tab_number,

                    barrier:
                      runner.tab_number,

                    weight_kg: 57,
                    apprentice_claim_kg: 0,
                    is_apprentice: false,

                    jockey_name:
                      "Test Jockey",

                    trainer_name:
                      "Test Trainer",

                    scratching_status_preview:
                      "UNVERIFIED",

                    prize_money: "",
                  })),

                provenance:
                  entries.map(runner => ({
                    provider_runner_id:
                      runner.runner_id,

                    runner_number:
                      runner.tab_number,
                  })),

                emergency_runners_preview: [],
                emergency_provenance: [],
              };
            }),
          };
        },
      },

      "./evidence": {
        attachEvidence(base) {
          return {
            ...base,

            meeting: {
              ...base.meeting,

              track_condition: "Good",

              track_condition_provisional:
                f.provisional,

              scratchings_collected_utc:
                f.scratchesCollected,

              conditions_collected_utc:
                f.conditionsCollected,
            },
          };
        },
      },

      "./recovery-evidence":
        recoveryEvidence,
    },
    env
  );

  async function run(options = {}) {
    return core.processPuntingFormMeeting(
      "245221",
      options.validateOnly ?? false,
      ACTOR,
      options.automated ?? true,
      options.scheduled ?? true,
      false,
      false,
      options.recovery ?? true
    );
  }

  return { run, calls };
}

// --------------------------------------------------
// Import-core refusal tests
// --------------------------------------------------

const coreRefusals = [
  {
    name: "Normal automatic creation still blocks today",
    options: { recovery: false },
    expected: /Same-day or past meeting/,
  },
  {
    name: "Recovery refuses yesterday",
    mutate: f => {
      f.meetingDate = "2026-12-22";
    },
    expected: /Recovery requires today's meeting/,
  },
  {
    name: "Recovery refuses tomorrow",
    mutate: f => {
      f.meetingDate = "2026-12-24";
    },
    expected: /Recovery requires today's meeting/,
  },
  {
    name: "Core independently blocks disabled recovery",
    env: {
      SMARTPUNT_V1_SAME_DAY_RECOVERY: "",
    },
    expected: /Same-day recovery not authorised/,
  },
  {
    name: "Core refuses non-automated recovery",
    options: { automated: false },
    expected: /Same-day recovery not authorised/,
  },
  {
    name: "International meeting recovery refused",
    mutate: f => {
      f.country = "NZ";
    },
    expected: /International meeting/,
  },
  {
    name: "Incomplete race programme refused",
    mutate: f => {
      f.fields.raw_response.payLoad.races.pop();
    },
    expected: /race coverage mismatch/,
  },
  {
    name: "Thirty-minute commencement buffer enforced",
    mutate: f => {
      f.races[0].start_time_utc =
        "2026-12-23T00:30:00Z";

      f.fields.raw_response.payLoad.races[0]
        .startTimeUTC =
          "12/23/2026 12:30:00 AM";
    },
    expected: /too close or commenced/,
  },
  {
    name: "Previous-day Fields snapshot refused",
    mutate: f => {
      f.fields.saved_at_utc =
        "2026-12-22T01:00:00Z";
    },
    expected: /Fields snapshot is not from today/,
  },
  {
    name: "Incomplete provider runner coverage refused",
    mutate: f => {
      f.fields.raw_response.payLoad.races[0]
        .runners.push({
          runnerId: "99",
          tabNo: 2,
          name: "Missing Horse",
        });
    },
    expected: /runner coverage mismatch/,
  },
  {
    name: "Changed provider horse identity refused",
    mutate: f => {
      f.fields.raw_response.payLoad.races[0]
        .runners[0].name = "Different Horse";
    },
    expected: /runner identity mismatch/,
  },
  {
    name: "Provisional track condition refused",
    mutate: f => {
      f.provisional = true;
    },
    expected: /confirmed track condition/,
  },
  {
    name: "Stale scratchings refused",
    mutate: f => {
      f.scratchesCollected =
        "2026-12-22T22:59:00Z";
    },
    expected: /current scratchings and conditions/,
  },
  {
    name: "Stale conditions refused",
    mutate: f => {
      f.conditionsCollected =
        "2026-12-22T22:59:00Z";
    },
    expected: /current scratchings and conditions/,
  },
  {
    name: "Missing Fields evidence refused",
    mutate: f => {
      f.fields = undefined;
    },
    expected: /No stored Fields evidence/,
  },
];

for (const item of coreRefusals) {
  test(item.name, async () => {
    const f = fixture();

    if (item.mutate) {
      item.mutate(f);
    }

    const endpoint = createCore(
      f,
      item.env
    );

    const result = await endpoint.run(
      item.options
    );

    assert.equal(
      result.success,
      false
    );

    assert.match(
      result.error,
      item.expected
    );

    assert.equal(
      endpoint.calls.rpc.length,
      0
    );

    assert.equal(
      endpoint.calls.revalidation,
      0
    );
  });
}

// --------------------------------------------------
// Successful mocked RPC routing
// --------------------------------------------------

test(
  "Valid recovery preview uses guarded validation RPC only",
  async () => {
    const endpoint = createCore(
      fixture(),
      {
        SMARTPUNT_V1_SAME_DAY_RECOVERY: "",
      }
    );

    const result = await endpoint.run({
      validateOnly: true,
    });

    assert.equal(result.success, true);
    assert.equal(endpoint.calls.rpc.length, 1);

    const rpc = endpoint.calls.rpc[0];

    assert.equal(
      rpc.name,
      "smartpunt_import_same_day_mapped_meeting"
    );

    assert.equal(
      rpc.payload.p_validate_only,
      true
    );

    assert.equal(
      rpc.payload.p_race_schedules.length,
      2
    );

    assert.equal(
      endpoint.calls.revalidation,
      0
    );
  }
);

test(
  "Valid recovery execution sends exact verified schedules",
  async () => {
    const endpoint = createCore(fixture());

    const result = await endpoint.run();

    assert.equal(result.success, true);
    assert.equal(endpoint.calls.rpc.length, 1);

    const rpc = endpoint.calls.rpc[0];

    assert.equal(
      rpc.name,
      "smartpunt_import_same_day_mapped_meeting"
    );

    assert.equal(
      rpc.payload.p_validate_only,
      false
    );

    assert.deepEqual(
      JSON.parse(
        JSON.stringify(
          rpc.payload.p_race_schedules
        )
      ),
      [
        {
          pf_race_id: "100",
          race_number: 1,
          scheduled_start_utc:
            "2026-12-23T01:00:00.000Z",
        },
        {
          pf_race_id: "101",
          race_number: 2,
          scheduled_start_utc:
            "2026-12-23T02:00:00.000Z",
        },
      ]
    );

    assert.equal(
      rpc.payload.p_races.length,
      2
    );

    assert.equal(
      endpoint.calls.fields,
      1
    );
  }
);

test(
  "Future automatic import still uses original RPC",
  async () => {
    const f = fixture();

    f.meetingDate = "2026-12-24";

    const endpoint = createCore(f, {
      SMARTPUNT_V1_SAME_DAY_RECOVERY: "",
    });

    const result = await endpoint.run({
      recovery: false,
    });

    assert.equal(result.success, true);
    assert.equal(endpoint.calls.rpc.length, 1);

    assert.equal(
      endpoint.calls.rpc[0].name,
      "smartpunt_import_new_mapped_meeting"
    );

    assert.equal(
      endpoint.calls.fields,
      0
    );

    assert.equal(
      Object.prototype.hasOwnProperty.call(
        endpoint.calls.rpc[0].payload,
        "p_race_schedules"
      ),
      false
    );
  }
);
