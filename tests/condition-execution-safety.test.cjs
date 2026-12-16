const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");

const routePath = path.join(
  __dirname,
  "../app/api/internal/punting-form-maintenance-execute/route.ts"
);

const source = fs.readFileSync(routePath, "utf8");

const compiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText;

const SECRET = "offline-condition-test-secret-only";

const TEST_COLLECTED_AT = new Date().toISOString();

const TEST_SCHEDULED_START = new Date(
  Date.now() + 3600000
).toISOString();

const approvedRequest = {
  mode: "condition_execute",
  meetingId: 1595,
  expectedEvidenceSnapshotId: "4386",
  expectedPreviousCondition: "Soft",
  expectedNewCondition: "Good",
};

function createEndpoint(options = {}) {
  const calls = {
    preparation: 0,
    rpc: 0,
    calculation: 0,
  };

  const preparation = {
    status: "CONDITION_CHANGE_CANDIDATE",
    meetingId: 1595,
    meetingDate: "2026-12-16",
    pfMeetingId: "245080",
    expectedCondition: "Soft",
    newCondition: "Good",
    raceCount: 1,
    raceSchedules: [
      {
        race_id: 11848,
        pf_race_id: "1383106",
        scheduled_start: TEST_SCHEDULED_START,
      },
    ],
    upcomingRaceIds: [11848],
    protectedRaceIds: [],
    expectedRefreshRaceIds: [11848],
    database_writes: 0,
    calculator_recalculations: 0,
    execution_authorised: false,
    evidence: {
      evidenceSnapshotId: "4386",
      evidenceCollectedAtUtc: TEST_COLLECTED_AT,
      providerEvidence: {},
    },
    ...options.preparation,
  };

  const database = {
    async rpc(name, parameters) {
      calls.rpc += 1;
      calls.rpcName = name;
      calls.rpcParameters = parameters;

      // No real database connection exists.
      throw new Error("OFFLINE_RPC_SENTINEL");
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
        return database;
      },
    },

    "@/lib/actions": {
      async calculateMaintenancePredictions() {
        calls.calculation += 1;
        throw new Error("Unexpected calculation");
      },
    },

    "@/lib/punting-form-scratching-identity": {
      async prepareAutomaticScratching() {
        throw new Error("Unexpected scratching");
      },
    },

    "@/lib/punting-form-scratching-batch": {
      async prepareAutomaticScratchingBatch() {
        throw new Error("Unexpected scratching batch");
      },
    },

    "@/lib/punting-form-condition-identity": {
      async prepareAutomaticConditionChange(
        client,
        meetingId
      ) {
        calls.preparation += 1;

        assert.equal(client, database);
        assert.equal(meetingId, 1595);

        return preparation;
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
        SMARTPUNT_V1_MAINTENANCE_EXECUTION: "enabled",
        SMARTPUNT_V1_CONDITION_EXECUTION: "enabled",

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
        "https://offline.invalid/maintenance",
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
async function getApprovedRequest() {
  const endpoint = createEndpoint();

  const preview = await endpoint.request({
    mode: "condition_preview",
    meetingId: 1595,
  });

  assert.equal(preview.status, 200);

  assert.equal(
    preview.body.status,
    "CONDITION_CHANGE_CANDIDATE"
  );

  assert.match(
    preview.body.preparationFingerprint,
    /^[a-f0-9]{64}$/
  );

  assert.equal(endpoint.calls.rpc, 0);
  assert.equal(endpoint.calls.calculation, 0);

  return {
    ...approvedRequest,
    expectedPreparationFingerprint:
      preview.body.preparationFingerprint,
  };
}
async function verifyEvidenceRefusal(
  requestBody,
  options = {}
) {
  const endpoint = createEndpoint(options);

  const result = await endpoint.request({
    ...(await getApprovedRequest()),
    ...requestBody,
  });

  assert.equal(result.status, 409);

  assert.equal(
    result.body.status,
    "CONDITION_EVIDENCE_CHANGED"
  );

  assert.equal(result.body.success, false);

  assert.equal(
    result.body.execution_attempted,
    false
  );

  assert.equal(
    result.body.reconciliation_required,
    false
  );

  assert.equal(result.body.database_writes, 0);

  assert.equal(
    result.body.calculator_recalculations,
    0
  );

  assert.equal(
    result.body.execution_authorised,
    false
  );

  assert.equal(endpoint.calls.preparation, 1);
  assert.equal(endpoint.calls.rpc, 0);
  assert.equal(endpoint.calls.calculation, 0);
}

test(
  "Changed evidence snapshot is refused before RPC",
  async () => {
    await verifyEvidenceRefusal({
      ...approvedRequest,
      expectedEvidenceSnapshotId: "4385",
    });
  }
);

test(
  "Changed previous condition is refused before RPC",
  async () => {
    await verifyEvidenceRefusal({
      ...approvedRequest,
      expectedPreviousCondition: "Heavy",
    });
  }
);

test(
  "Changed new condition is refused before RPC",
  async () => {
    await verifyEvidenceRefusal({
      ...approvedRequest,
      expectedNewCondition: "Heavy",
    });
  }
);

test(
  "New provider evidence after preview is refused",
  async () => {
    await verifyEvidenceRefusal(
      approvedRequest,
      {
        preparation: {
          evidence: {
            evidenceSnapshotId: "4387",
            evidenceCollectedAtUtc:
              new Date().toISOString(),
            providerEvidence: {},
          },
        },
      }
    );
  }
);

test(
  "Missing evidence parameters are refused",
  async () => {
    const endpoint = createEndpoint();

    const result = await endpoint.request({
      mode: "condition_execute",
      meetingId: 1595,
    });

    assert.equal(result.status, 400);
    assert.equal(endpoint.calls.preparation, 0);
    assert.equal(endpoint.calls.rpc, 0);
  }
);

test(
  "Disabled condition execution is refused",
  async () => {
    const endpoint = createEndpoint({
      env: {
        SMARTPUNT_V1_CONDITION_EXECUTION:
          "disabled",
      },
    });

    const result = await endpoint.request(
      await getApprovedRequest()
    );

    assert.equal(result.status, 503);

    assert.equal(
      result.body.status,
      "EXECUTION_NOT_ACTIVATED"
    );

    assert.equal(endpoint.calls.preparation, 0);
    assert.equal(endpoint.calls.rpc, 0);
  }
);

test(
  "Unauthorised request is refused",
  async () => {
    const endpoint = createEndpoint();

    const result = await endpoint.request(
      await getApprovedRequest(),
      "incorrect-secret"
    );

    assert.equal(result.status, 401);
    assert.equal(endpoint.calls.preparation, 0);
    assert.equal(endpoint.calls.rpc, 0);
  }
);

test(
  "Expired evidence is refused before RPC",
  async () => {
    const endpoint = createEndpoint({
      preparation: {
        evidence: {
          evidenceSnapshotId: "4386",
          evidenceCollectedAtUtc: new Date(
            Date.now() - 7200000
          ).toISOString(),
          providerEvidence: {},
        },
      },
    });

    const result = await endpoint.request(
      await getApprovedRequest()
    );

    assert.equal(result.status, 409);

    assert.equal(
      result.body.execution_attempted,
      false
    );

    assert.equal(endpoint.calls.rpc, 0);
    assert.equal(endpoint.calls.calculation, 0);
  }
);

test(
  "Matching evidence reaches mocked execution RPC",
  async () => {
    const endpoint = createEndpoint();

    const result = await endpoint.request(
      await getApprovedRequest()
    );

    assert.equal(endpoint.calls.preparation, 1);
    assert.equal(endpoint.calls.rpc, 1);
    assert.equal(endpoint.calls.calculation, 0);

    assert.equal(
      endpoint.calls.rpcName,
      "smartpunt_execute_guarded_condition_change"
    );

    assert.deepEqual(
      Array.from(
        endpoint.calls.rpcParameters
          .p_expected_updated_race_ids
      ),
      [11848]
    );

    assert.deepEqual(
      Array.from(
        endpoint.calls.rpcParameters
          .p_expected_protected_race_ids
      ),
      []
    );

    assert.deepEqual(
      Array.from(
        endpoint.calls.rpcParameters
          .p_expected_refresh_race_ids
      ),
      [11848]
    );

    // The mocked RPC deliberately throws.
    // The endpoint must require reconciliation.

    assert.equal(result.status, 500);

    assert.equal(
      result.body.execution_attempted,
      true
    );

    assert.equal(
      result.body.reconciliation_required,
      true
    );
  }
);
test(
  "Changed race schedule is refused before RPC",
  async () => {
    await verifyEvidenceRefusal(
      approvedRequest,
      {
        preparation: {
          raceSchedules: [
            {
              race_id: 11848,
              pf_race_id: "1383106",
              scheduled_start: new Date(
                Date.parse(TEST_SCHEDULED_START)
                  + 600000
              ).toISOString(),
            },
          ],
        },
      }
    );
  }
);

test(
  "Changed provider race mapping is refused before RPC",
  async () => {
    await verifyEvidenceRefusal(
      approvedRequest,
      {
        preparation: {
          raceSchedules: [
            {
              race_id: 11848,
              pf_race_id: "1383107",
              scheduled_start:
                TEST_SCHEDULED_START,
            },
          ],
        },
      }
    );
  }
);

test(
  "Changed provider meeting mapping is refused",
  async () => {
    await verifyEvidenceRefusal(
      approvedRequest,
      {
        preparation: {
          pfMeetingId: "245081",
        },
      }
    );
  }
);

test(
  "Changed race eligibility is refused before RPC",
  async () => {
    await verifyEvidenceRefusal(
      approvedRequest,
      {
        preparation: {
          status:
            "NO_REMAINING_ELIGIBLE_RACES",
          upcomingRaceIds: [],
          protectedRaceIds: [11848],
          expectedRefreshRaceIds: [],
        },
      }
    );
  }
);

test(
  "Changed refresh obligation is refused before RPC",
  async () => {
    await verifyEvidenceRefusal(
      approvedRequest,
      {
        preparation: {
          expectedRefreshRaceIds: [],
        },
      }
    );
  }
);

test(
  "Changed meeting date is refused before RPC",
  async () => {
    await verifyEvidenceRefusal(
      approvedRequest,
      {
        preparation: {
          meetingDate: "2026-12-17",
        },
      }
    );
  }
);

test(
  "Missing preparation fingerprint is refused",
  async () => {
    const endpoint = createEndpoint();

    const result = await endpoint.request(
      approvedRequest
    );

    assert.equal(result.status, 400);
    assert.equal(endpoint.calls.preparation, 0);
    assert.equal(endpoint.calls.rpc, 0);
  }
);

test(
  "Invalid preparation fingerprint is refused",
  async () => {
    const endpoint = createEndpoint();

    const result = await endpoint.request({
      ...approvedRequest,
      expectedPreparationFingerprint: "invalid",
    });

    assert.equal(result.status, 400);
    assert.equal(endpoint.calls.preparation, 0);
    assert.equal(endpoint.calls.rpc, 0);
  }
);

test(
  "Different valid fingerprint is refused before RPC",
  async () => {
    await verifyEvidenceRefusal({
      ...approvedRequest,
      expectedPreparationFingerprint:
        "0".repeat(64),
    });
  }
);
