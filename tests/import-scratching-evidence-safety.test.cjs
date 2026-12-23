const test = require("node:test");
const assert = require("node:assert/strict");

const { attachEvidence } = require(
  "../app/admin/punting-form-import/evidence.ts"
);

const MID = "245221";
const DATE = "2026-12-23";
const RAW_DATE = "23-12-2026";

function race(number, id, runners) {
  const entries = runners.map(
    ([tab, runnerId, emergency]) => ({
      emergency,
      prov: {
        runner_number: tab,
        provider_runner_id: runnerId,
      },
      preview: {
        runner_number: tab,
        barrier: String(tab),
        original_barrier: String(tab),
        scratching_status_preview: "UNVERIFIED",
      },
    })
  );

  return {
    race: {
      provider_race_id: id,
      provider_meeting_id: MID,
      race_number: number,
    },
    provenance: entries
      .filter(x => !x.emergency)
      .map(x => x.prov),
    runners_json_preview: entries
      .filter(x => !x.emergency)
      .map(x => x.preview),
    emergency_provenance: entries
      .filter(x => x.emergency)
      .map(x => x.prov),
    emergency_runners_preview: entries
      .filter(x => x.emergency)
      .map(x => x.preview),
    warnings: [],
  };
}

function setup() {
  return {
    meeting: {
      provider_meeting_id: MID,
      meeting_date: DATE,
      meeting_name: "Hobart",
    },
    blockers: ["Existing translator blocker"],
    races: [
      race(1, "1384194", [
        [3, "1115737"],
        [5, "100005"],
      ]),
      race(2, "1384195", [
        [10, "1134875"],
        [4, "100004"],
        [11, "100011", true],
      ]),
      race(3, "1384196", [
        [1, "996021"],
        [5, "100006"],
      ]),
      race(7, "1384200", [
        [10, "1128237"],
        [5, "100007"],
      ]),
      race(8, "1384201", [
        [2, "964034"],
        [5, "100008"],
      ]),
    ],
  };
}

function record(raceNo, tabNo, raceId, runnerId) {
  return {
    meetingId: MID,
    meetingDate: RAW_DATE,
    track: "Hobart",
    raceNo,
    tabNo,
    raceId,
    runnerId,
  };
}

const exact = record(
  1, 3, "1384194", "1115737"
);

const zero = record(
  2, 10, "0", "0"
);

function snapshot(endpoint, entries) {
  return {
    endpoint,
    meeting_id: null,
    saved_at_utc: "2026-12-21T21:07:09Z",
    raw_response: {
      statusCode: 200,
      payLoad: entries,
    },
  };
}

function run(p, records) {
  return attachEvidence(
    p,
    snapshot("scratchings", records),
    snapshot("conditions", [
      {
        meetingId: MID,
        meetingDate: DATE + "T00:00:00",
        track: "Hobart",
        abandonded: false,
        trackCondition: "Good",
        trackConditionNumber: "4",
      },
    ])
  );
}

function scratched(p) {
  return p.races.flatMap(r =>
    [
      ...r.runners_json_preview,
      ...r.emergency_runners_preview,
    ]
      .filter(
        x =>
          x.scratching_status_preview ===
          "SCRATCHED (snapshot)"
      )
      .map(
        x => [r.race.race_number, x.runner_number]
      )
  );
}

function pass(
  records,
  expected,
  modify = () => {}
) {
  const p = setup();
  modify(p);

  const original = structuredClone(records);
  const result = run(p, records);

  assert.deepEqual(
    result.blockers,
    ["Existing translator blocker"]
  );

  assert.deepEqual(scratched(result), expected);
  assert.deepEqual(records, original);

  assert.equal(
    result.meeting.track_condition,
    "Good 4"
  );
}

function reject(
  records,
  modify = () => {}
) {
  const p = setup();
  modify(p);

  const original = structuredClone(records);
  const result = run(p, records);

  assert.ok(result.blockers.length > 1);
  assert.deepEqual(scratched(result), []);
  assert.deepEqual(records, original);
}

test(
  "Hobart mixed five-record snapshot resolves all five",
  () => {
    pass(
      [
        exact,
        zero,
        record(3, 1, "1384196", "996021"),
        record(7, 10, "1384200", "1128237"),
        record(8, 2, "1384201", "964034"),
      ],
      [
        [1, 3],
        [2, 10],
        [3, 1],
        [7, 10],
        [8, 2],
      ]
    );
  }
);

test("Numeric zero IDs are accepted", () => {
  pass(
    [{ ...zero, raceId: 0, runnerId: 0 }],
    [[2, 10]]
  );
});

test(
  "Different zero-ID records resolve separately including emergency",
  () => {
    pass(
      [zero, record(2, 11, "0", "0")],
      [[2, 10], [2, 11]]
    );
  }
);

test("Unrelated meeting is ignored", () => {
  pass(
    [
      exact,
      {
        ...zero,
        meetingId: "999",
        track: "Orange",
      },
    ],
    [[1, 3]]
  );
});

test("Empty scratching list is valid", () => {
  pass([], []);
});

for (const [name, changes] of [
  [
    "Mixed zero race and positive runner",
    { runnerId: "1134875" },
  ],
  [
    "Positive race and zero runner",
    { raceId: "1384195" },
  ],
  [
    "Missing race identity",
    { raceId: undefined },
  ],
  [
    "Missing runner identity",
    { runnerId: null },
  ],
  [
    "Conflicting positive race",
    {
      raceId: "1384194",
      runnerId: "1134875",
    },
  ],
  [
    "Conflicting positive runner",
    {
      raceId: "1384195",
      runnerId: "100004",
    },
  ],
  [
    "Unknown race number",
    { raceNo: 99 },
  ],
  [
    "Unknown TAB number",
    { tabNo: 99 },
  ],
  [
    "Wrong date",
    { meetingDate: "24-12-2026" },
  ],
  [
    "Wrong track",
    { track: "Launceston" },
  ],
  [
    "Wrong meeting ID with matching track and date",
    { meetingId: "999" },
  ],
  [
    "Noncanonical provider ID",
    { raceId: "00" },
  ],
]) {
  test(
    name + " is refused without partial changes",
    () => {
      reject([
        exact,
        { ...zero, ...changes },
      ]);
    }
  );
}

test(
  "Duplicate zero and exact evidence is refused",
  () => {
    reject([
      exact,
      zero,
      record(2, 10, "1384195", "1134875"),
    ]);
  }
);

test("Ambiguous race number is refused", () => {
  reject([exact, zero], p => {
    p.races.push(
      race(2, "99999", [[10, "123"]])
    );
  });
});

test(
  "Duplicate provider race ID is refused",
  () => {
    reject([exact, zero], p => {
      p.races.push(
        race(9, "1384195", [[10, "123"]])
      );
    });
  }
);

test(
  "Ambiguous TAB across normal and emergency refused",
  () => {
    reject([exact, zero], p => {
      p.races[1]
        .emergency_provenance[0]
        .runner_number = 10;

      p.races[1]
        .emergency_runners_preview[0]
        .runner_number = 10;
    });
  }
);

test(
  "Duplicate provider runner ID is refused",
  () => {
    reject([exact, zero], p => {
      p.races[1]
        .provenance[1]
        .provider_runner_id = "1134875";
    });
  }
);

test(
  "Runner provenance mismatch is refused",
  () => {
    reject([exact, zero], p => {
      p.races[1]
        .runners_json_preview[0]
        .runner_number = 8;
    });
  }
);

test(
  "Incomplete provenance is refused",
  () => {
    reject([exact, zero], p => {
      p.races[1].provenance.pop();
    });
  }
);

test(
  "Original draw fallback is preserved",
  () => {
    const p = setup();

    p.races[0]
      .runners_json_preview[1]
      .barrier = "3";

    const result = run(p, [zero]);

    assert.deepEqual(
      result.blockers,
      ["Existing translator blocker"]
    );

    assert.deepEqual(
      result.races[0]
        .runners_json_preview
        .map(x => x.barrier),
      ["3", "5"]
    );

    assert.deepEqual(
      scratched(result),
      [[2, 10]]
    );
  }
);
