const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");

const MEETING_ID = 1615;
const PF_MEETING_ID = "245125";

const START = new Date(
  Date.now() + 86400000
);

const SECOND_START = new Date(
  START.getTime() + 2100000
);

function perthDate(date) {
  const parts = new Intl.DateTimeFormat(
    "en-AU",
    {
      timeZone: "Australia/Perth",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }
  ).formatToParts(date);

  const part = (type) =>
    parts.find((item) => item.type === type)
      .value;

  return (
    part("year") +
    "-" +
    part("month") +
    "-" +
    part("day")
  );
}

// Keep both synthetic races on the same
// Perth calendar date.

if (
  perthDate(START) !== perthDate(SECOND_START)
) {
  START.setTime(
    START.getTime() + 3600000
  );

  SECOND_START.setTime(
    START.getTime() + 2100000
  );
}

const DATE = perthDate(START);

function loadModule(filename, modules) {
  const file = path.join(
    __dirname,
    "../lib",
    filename
  );

  const compiled = ts.transpileModule(
    fs.readFileSync(file, "utf8"),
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

      Date,

      require(name) {
        if (
          !Object.prototype.hasOwnProperty.call(
            modules,
            name
          )
        ) {
          throw new Error(
            `Unexpected module: ${name}`
          );
        }

        return modules[name];
      },
    },
    { filename: file }
  );

  return module.exports;
}

function createFixture() {
  const meeting = {
    id: MEETING_ID,
    meeting_date: DATE,
    track_condition: "Good",
    abandoned_at: null,
    calculator_released_at: null,
  };

  const localRaces = [
    {
      id: 12010,
      meeting_id: MEETING_ID,
      race_number: 1,
      status: "draft",
      published_at: null,
      abandoned_at: null,
      track_condition: "Good",
      place_terms: "top_3",
    },
    {
      id: 12011,
      meeting_id: MEETING_ID,
      race_number: 2,
      status: "draft",
      published_at: null,
      abandoned_at: null,
      track_condition: "Good",
      place_terms: "top_2",
    },
  ];

  const meetingMappings = [
    {
      pf_meeting_id: PF_MEETING_ID,
      smartpunt_meeting_id: MEETING_ID,
    },
  ];

  const raceMappings = [
    {
      pf_race_id: "999991",
      pf_meeting_id: PF_MEETING_ID,
      smartpunt_race_id: 12010,
    },
    {
      pf_race_id: "999992",
      pf_meeting_id: PF_MEETING_ID,
      smartpunt_race_id: 12011,
    },
  ];

  const providerMeetings = [
    {
      meeting_id: PF_MEETING_ID,
      meeting_date: DATE,
    },
  ];

  const providerRaces = [
    {
      race_id: "999991",
      meeting_id: PF_MEETING_ID,
      race_number: 1,
      start_time_utc: START.toISOString(),
    },
    {
      race_id: "999992",
      meeting_id: PF_MEETING_ID,
      race_number: 2,
      start_time_utc:
        SECOND_START.toISOString(),
    },
  ];

  const calls = {
    localReads: 0,
    providerReads: 0,
    completeProviderReads: 0,
    individualProviderReads: 0,
  };

  const fixture = {
    meeting,
    localRaces,
    meetingMappings,
    raceMappings,
    providerMeetings,
    providerRaces,
    calls,

    localError: false,
    providerError: false,
    localCountOverride: null,

    changeIndividualSchedule: false,
    changeFinalSchedule: false,
    reverseFinalProviderOrder: false,
    equivalentFinalTimestamp: false,
  };

  const database = {
    from(table) {
      const tables = {
        meetings: [fixture.meeting],
        races: fixture.localRaces,
        pf_meeting_map:
          fixture.meetingMappings,
        pf_race_map:
          fixture.raceMappings,
      };

      assert.ok(
        Object.hasOwn(tables, table),
        `Unexpected table: ${table}`
      );

      let rows = [...tables[table]];
      let requestedCount = false;
      let maximum = Infinity;

      const query = {
        select(columns, options = {}) {
          requestedCount =
            options.count === "exact";

          return this;
        },

        eq(field, value) {
          rows = rows.filter(
            (row) =>
              String(row[field]) ===
              String(value)
          );

          return this;
        },

        in(field, values) {
          const accepted = new Set(
            values.map(String)
          );

          rows = rows.filter(
            (row) =>
              accepted.has(
                String(row[field])
              )
          );

          return this;
        },

        order(field, options = {}) {
          rows.sort((a, b) => {
            const comparison =
              Number(a[field]) -
              Number(b[field]);

            return options.ascending === false
              ? -comparison
              : comparison;
          });

          return this;
        },

        limit(value) {
          maximum = value;
          return this;
        },

        async maybeSingle() {
          calls.localReads += 1;

          if (
            fixture.localError ||
            rows.length > 1
          ) {
            return {
              data: null,
              error: {
                message: "LOCAL_READ_FAILED",
              },
            };
          }

          return {
            data: rows[0]
              ? structuredClone(rows[0])
              : null,

            error: null,
          };
        },

        then(resolve, reject) {
          calls.localReads += 1;

          const count =
            table === "races" &&
            fixture.localCountOverride !== null
              ? fixture.localCountOverride
              : rows.length;

          return Promise.resolve({
            data: fixture.localError
              ? null
              : structuredClone(
                  rows.slice(0, maximum)
                ),

            error: fixture.localError
              ? {
                  message: "LOCAL_READ_FAILED",
                }
              : null,

            count: requestedCount
              ? count
              : null,
          }).then(resolve, reject);
        },
      };

      return query;
    },
  };

  async function readRows(
    table,
    options = {}
  ) {
    calls.providerReads += 1;

    if (fixture.providerError) {
      throw new Error(
        "PROVIDER_READ_FAILED"
      );
    }

    assert.ok(
      ["meetings", "races"].includes(table)
    );

    const source =
      table === "meetings"
        ? fixture.providerMeetings
        : fixture.providerRaces;

    let rows = structuredClone(source);

    for (const [field, value] of
      Object.entries(
        options.filters ?? {}
      )
    ) {
      rows = rows.filter(
        (row) =>
          String(row[field]) ===
          String(value)
      );
    }

    if (table === "races") {
      if (options.filters?.race_id) {
        calls.individualProviderReads += 1;

        if (
          fixture.changeIndividualSchedule &&
          rows.length
        ) {
          rows[0].start_time_utc =
            new Date(
              Date.parse(
                rows[0].start_time_utc
              ) + 60000
            ).toISOString();
        }
      } else {
        calls.completeProviderReads += 1;

        if (
          calls.completeProviderReads % 2 === 0
        ) {
          if (
            fixture.changeFinalSchedule &&
            rows.length
          ) {
            rows[0].start_time_utc =
              new Date(
                Date.parse(
                  rows[0].start_time_utc
                ) + 60000
              ).toISOString();
          }

          if (
            fixture.equivalentFinalTimestamp &&
            rows.length
          ) {
            rows[0].start_time_utc =
              new Date(
                rows[0].start_time_utc
              );
          }

          if (
            fixture.reverseFinalProviderOrder
          ) {
            rows.reverse();
          }
        }
      }
    }

    return rows.slice(
      0,
      options.limit ?? rows.length
    );
  }

  const raceModule = loadModule(
    "punting-form-race-schedule.ts",
    {
      "server-only": {},
      "@/lib/v2-explorer": {
        v2Rows: readRows,
      },
    }
  );

  const meetingModule = loadModule(
    "punting-form-meeting-schedule.ts",
    {
      "server-only": {},
      "node:crypto": require("node:crypto"),

      "@/lib/v2-explorer": {
        v2Rows: readRows,
      },

      "@/lib/punting-form-race-schedule":
        raceModule,
    }
  );

  fixture.resolve = (
    meetingId = MEETING_ID
  ) =>
    meetingModule
      .resolvePuntingFormMeetingSchedule(
        database,
        meetingId,
        readRows
      );

  fixture.resolveRace = (changes = {}) =>
    raceModule.resolvePuntingFormRaceSchedule(
      {
        raceId: 12010,
        meetingDate: DATE,
        raceNumber: 1,
        pfMeetingId: PF_MEETING_ID,
        pfRaceId: "999991",
        ...changes,
      },
      readRows
    );

  return fixture;
}

// Successful complete meeting verification.

test(
  "Verifies complete meeting without writes",
  async () => {
    const fixture = createFixture();

    const result = await fixture.resolve();

    assert.equal(
      result.status,
      "MEETING_SCHEDULE_VERIFIED"
    );

    assert.equal(
      result.meeting_id,
      MEETING_ID
    );

    assert.equal(result.race_count, 2);
    assert.equal(result.provider_race_count, 2);

    assert.deepEqual(
      Array.from(result.race_ids),
      [12010, 12011]
    );

    assert.equal(
      result.earliest_scheduled_start,
      START.toISOString()
    );

    assert.match(
      result.schedule_fingerprint,
      /^[a-f0-9]{64}$/
    );

    assert.equal(
      result.complete_race_coverage,
      true
    );

    assert.equal(result.database_writes, 0);
    assert.equal(
      result.calculator_recalculations,
      0
    );

    assert.equal(
      result.publication_authorised,
      false
    );

    assert.equal(
      result.execution_authorised,
      false
    );

    assert.equal(
      fixture.calls.completeProviderReads,
      2
    );

    assert.equal(
      fixture.calls.individualProviderReads,
      2
    );
  }
);

// Stable approval fingerprints.

test(
  "Unchanged meeting produces stable fingerprint",
  async () => {
    const fixture = createFixture();

    const first = await fixture.resolve();
    const second = await fixture.resolve();

    assert.equal(
      first.schedule_fingerprint,
      second.schedule_fingerprint
    );
  }
);

test(
  "Equivalent provider timestamps preserve fingerprint",
  async () => {
    const fixture = createFixture();

    const first = await fixture.resolve();

    fixture.equivalentFinalTimestamp = true;

    const second = await fixture.resolve();

    assert.equal(
      first.schedule_fingerprint,
      second.schedule_fingerprint
    );
  }
);

test(
  "Provider row ordering does not invalidate approval",
  async () => {
    const fixture = createFixture();

    const first = await fixture.resolve();

    fixture.reverseFinalProviderOrder = true;

    const second = await fixture.resolve();

    assert.equal(
      first.schedule_fingerprint,
      second.schedule_fingerprint
    );
  }
);

test(
  "Changed valid place terms change fingerprint",
  async () => {
    const fixture = createFixture();

    const first = await fixture.resolve();

    fixture.localRaces[0].place_terms =
      "win_only";

    const second = await fixture.resolve();

    assert.notEqual(
      first.schedule_fingerprint,
      second.schedule_fingerprint
    );
  }
);

test(
  "Changed valid start time changes fingerprint",
  async () => {
    const fixture = createFixture();

    const first = await fixture.resolve();

    fixture.providerRaces[0].start_time_utc =
      new Date(
        START.getTime() + 60000
      ).toISOString();

    const second = await fixture.resolve();

    assert.notEqual(
      first.schedule_fingerprint,
      second.schedule_fingerprint
    );
  }
);

// Meeting eligibility.

test("Rejects invalid meeting ID", async () => {
  const fixture = createFixture();

  await assert.rejects(
    () => fixture.resolve(-1),
    /Invalid SmartPunt meeting ID/
  );

  assert.equal(
    fixture.calls.localReads,
    0
  );

  assert.equal(
    fixture.calls.providerReads,
    0
  );
});

for (const [name, mutate, expected] of [
  [
    "Missing local meeting",
    (f) => {
      f.meeting.id = 999;
    },
    /V1 meeting unavailable/,
  ],
  [
    "Abandoned meeting",
    (f) => {
      f.meeting.abandoned_at =
        new Date().toISOString();
    },
    /V1 meeting is not eligible/,
  ],
  [
    "Already released meeting",
    (f) => {
      f.meeting.calculator_released_at =
        new Date().toISOString();
    },
    /V1 meeting is not eligible/,
  ],
  [
    "Past meeting date",
    (f) => {
      f.meeting.meeting_date =
        "2000-01-01";
    },
    /V1 meeting date has passed/,
  ],
  [
    "Invalid meeting condition",
    (f) => {
      f.meeting.track_condition =
        "Unknown";
    },
    /Invalid V1 meeting condition/,
  ],
  [
    "Missing meeting mapping",
    (f) => {
      f.meetingMappings.length = 0;
    },
    /V1 meeting mapping unavailable/,
  ],
  [
    "Duplicate meeting mapping",
    (f) => {
      f.meetingMappings.push({
        ...f.meetingMappings[0],
      });
    },
    /V1 meeting mapping unavailable/,
  ],
  [
    "Conflicting reverse meeting mapping",
    (f) => {
      f.meetingMappings.push({
        pf_meeting_id: PF_MEETING_ID,
        smartpunt_meeting_id: 999,
      });
    },
    /Reverse meeting mapping mismatch/,
  ],
  [
    "Missing provider meeting",
    (f) => {
      f.providerMeetings.length = 0;
    },
    /V2 meeting identity mismatch/,
  ],
  [
    "Incorrect provider meeting date",
    (f) => {
      f.providerMeetings[0].meeting_date =
        "2000-01-01";
    },
    /V2 meeting identity mismatch/,
  ],
  [
    "Duplicate provider meeting",
    (f) => {
      f.providerMeetings.push({
        ...f.providerMeetings[0],
      });
    },
    /V2 meeting identity mismatch/,
  ],
  [
    "Local database unavailable",
    (f) => {
      f.localError = true;
    },
    /V1 meeting unavailable/,
  ],
  [
    "Provider database unavailable",
    (f) => {
      f.providerError = true;
    },
    /PROVIDER_READ_FAILED/,
  ],
]) {
  test(`Rejects ${name}`, async () => {
    const fixture = createFixture();

    mutate(fixture);

    await assert.rejects(
      () => fixture.resolve(),
      expected
    );
  });
}

// Race coverage and eligibility.

for (const [name, mutate, expected] of [
  [
    "Empty local race set",
    (f) => {
      f.localRaces.length = 0;
    },
    /Complete V1 race coverage unavailable/,
  ],
  [
    "Truncated local race coverage",
    (f) => {
      f.localCountOverride = 3;
    },
    /Complete V1 race coverage unavailable/,
  ],
  [
    "Missing provider race",
    (f) => {
      f.providerRaces.pop();
    },
    /V1 and V2 race coverage mismatch/,
  ],
  [
    "Additional provider race",
    (f) => {
      f.providerRaces.push({
        ...f.providerRaces[0],
        race_id: "999993",
        race_number: 3,
      });
    },
    /V1 and V2 race coverage mismatch/,
  ],
  [
    "Duplicate provider race ID",
    (f) => {
      f.providerRaces[1].race_id =
        f.providerRaces[0].race_id;
    },
    /Invalid or duplicate V2 race identity/,
  ],
  [
    "Duplicate provider race number",
    (f) => {
      f.providerRaces[1].race_number = 1;
    },
    /Invalid or duplicate V2 race identity/,
  ],
  [
    "Duplicate local race ID",
    (f) => {
      f.localRaces[1].id = 12010;
    },
    /Invalid or duplicate V1 race identity/,
  ],
  [
    "Duplicate local race number",
    (f) => {
      f.localRaces[1].race_number = 1;
    },
    /Invalid or duplicate V1 race identity/,
  ],
  [
    "Published local race",
    (f) => {
      f.localRaces[1].status =
        "published";
    },
    /Invalid or duplicate V1 race identity/,
  ],
  [
    "Abandoned local race",
    (f) => {
      f.localRaces[1].abandoned_at =
        new Date().toISOString();
    },
    /Invalid or duplicate V1 race identity/,
  ],
  [
    "Unexpected published timestamp",
    (f) => {
      f.localRaces[1].published_at =
        new Date().toISOString();
    },
    /Invalid or duplicate V1 race identity/,
  ],
  [
    "Inconsistent race condition",
    (f) => {
      f.localRaces[1].track_condition =
        "Soft";
    },
    /Invalid or duplicate V1 race identity/,
  ],
  [
    "Invalid place terms",
    (f) => {
      f.localRaces[1].place_terms =
        "invalid";
    },
    /Invalid or duplicate V1 race identity/,
  ],
  [
    "Missing place terms",
    (f) => {
      delete f.localRaces[1].place_terms;
    },
    /Invalid or duplicate V1 race identity/,
  ],
]) {
  test(`Rejects ${name}`, async () => {
    const fixture = createFixture();

    mutate(fixture);

    await assert.rejects(
      () => fixture.resolve(),
      expected
    );
  });
}

// Race mapping integrity.

for (const [name, mutate, expected] of [
  [
    "Missing race mapping",
    (f) => {
      f.raceMappings.pop();
    },
    /Complete race mapping coverage unavailable/,
  ],
  [
    "Additional race mapping",
    (f) => {
      f.raceMappings.push({
        ...f.raceMappings[0],
        smartpunt_race_id: 999,
      });
    },
    /Complete race mapping coverage unavailable/,
  ],
  [
    "Duplicate local race mapping",
    (f) => {
      f.raceMappings[1].smartpunt_race_id =
        12010;
    },
    /Invalid or duplicate race mapping/,
  ],
  [
    "Duplicate provider race mapping",
    (f) => {
      f.raceMappings[1].pf_race_id =
        "999991";
    },
    /Invalid or duplicate race mapping/,
  ],
  [
    "Unknown provider race mapping",
    (f) => {
      f.raceMappings[1].pf_race_id =
        "999999";
    },
    /Invalid or duplicate race mapping/,
  ],
  [
    "Unknown local race mapping",
    (f) => {
      f.raceMappings[1].smartpunt_race_id =
        999;
    },
    /Invalid or duplicate race mapping/,
  ],
  [
    "Local race mapped to another meeting",
    (f) => {
      f.raceMappings.push({
        pf_race_id: "888888",
        pf_meeting_id: "888888",
        smartpunt_race_id: 12010,
      });
    },
    /Reverse race mapping coverage mismatch/,
  ],
  [
    "Swapped provider race mappings",
    (f) => {
      f.raceMappings[0].pf_race_id =
        "999992";

      f.raceMappings[1].pf_race_id =
        "999991";
    },
    /Provider race number mismatch/,
  ],
]) {
  test(`Rejects ${name}`, async () => {
    const fixture = createFixture();

    mutate(fixture);

    await assert.rejects(
      () => fixture.resolve(),
      expected
    );
  });
}

// Schedule consistency and timing.

for (const [name, mutate, expected] of [
  [
    "Missing race start time",
    (f) => {
      f.providerRaces[0].start_time_utc =
        null;
    },
    /Missing V2 race start time/,
  ],
  [
    "Race start without timezone",
    (f) => {
      f.providerRaces[0].start_time_utc =
        START.toISOString().replace("Z", "");
    },
    /no explicit timezone/,
  ],
  [
    "Invalid race start timestamp",
    (f) => {
      f.providerRaces[0].start_time_utc =
        "invalidZ";
    },
    /Invalid V2 race start time/,
  ],
  [
    "Race scheduled on incorrect date",
    (f) => {
      f.providerRaces[0].start_time_utc =
        new Date(
          START.getTime() + 86400000
        ).toISOString();
    },
    /V2 scheduled start date does not match V1/,
  ],
  [
    "Individual schedule changes during verification",
    (f) => {
      f.changeIndividualSchedule = true;
    },
    /Individual race schedule differs/,
  ],
  [
    "Final provider schedule changes",
    (f) => {
      f.changeFinalSchedule = true;
    },
    /Provider race set changed/,
  ],
]) {
  test(`Rejects ${name}`, async () => {
    const fixture = createFixture();

    mutate(fixture);

    await assert.rejects(
      () => fixture.resolve(),
      expected
    );
  });
}

test(
  "Rejects commenced meeting",
  async () => {
    const fixture = createFixture();

    const past = new Date(
      Date.now() - 60000
    );

    const date = perthDate(past);

    fixture.meeting.meeting_date = date;

    fixture.providerMeetings[0]
      .meeting_date = date;

    fixture.providerRaces[0]
      .start_time_utc =
        past.toISOString();

    await assert.rejects(
      () => fixture.resolve(),
      /V1 meeting date has passed|Race schedule is not eligible/
    );
  }
);

// Existing individual race resolver.

test(
  "Individual resolver verifies future race",
  async () => {
    const fixture = createFixture();

    const result =
      await fixture.resolveRace();

    assert.equal(
      result.status,
      "BEFORE_START"
    );

    assert.equal(
      result.scheduledStartUtc,
      START.toISOString()
    );

    assert.equal(
      result.executionAuthorised,
      false
    );
  }
);

test(
  "Individual resolver protects unmapped race",
  async () => {
    const fixture = createFixture();

    const result =
      await fixture.resolveRace({
        pfMeetingId: null,
        pfRaceId: null,
      });

    assert.equal(
      result.status,
      "UNMAPPED"
    );

    assert.equal(
      result.executionAuthorised,
      false
    );

    assert.equal(
      fixture.calls.providerReads,
      0
    );
  }
);

test(
  "Individual resolver rejects partial mapping",
  async () => {
    const fixture = createFixture();

    await assert.rejects(
      () =>
        fixture.resolveRace({
          pfRaceId: null,
        }),
      /Incomplete Punting Form race mapping/
    );
  }
);

test(
  "Individual resolver rejects incorrect race number",
  async () => {
    const fixture = createFixture();

    await assert.rejects(
      () =>
        fixture.resolveRace({
          raceNumber: 99,
        }),
      /V2 race schedule mismatch/
    );
  }
);

test(
  "Individual resolver protects commenced race",
  async () => {
    const fixture = createFixture();

    const past = new Date(
      Date.now() - 60000
    );

    const date = perthDate(past);

    fixture.providerMeetings[0]
      .meeting_date = date;

    fixture.providerRaces[0]
      .start_time_utc =
        past.toISOString();

    const result =
      await fixture.resolveRace({
        meetingDate: date,
      });

    assert.equal(
      result.status,
      "START_TIME_PASSED"
    );

    assert.equal(
      result.executionAuthorised,
      false
    );
  }
);
