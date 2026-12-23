import type { translateMeeting } from './translate';

type Row = Record<string, unknown>;

function positiveIdentity(value: unknown): string | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0
      ? String(value)
      : null;
  }

  if (
    typeof value === 'string' &&
    /^[1-9][0-9]*$/.test(value)
  ) {
    return value;
  }

  return null;
}

function object(v: unknown): Row {
  if (
    !v ||
    typeof v !== 'object' ||
    Array.isArray(v)
  ) {
    throw new Error('Invalid evidence object');
  }

  return v as Row;
}

function payload(
  row: Row | undefined,
  endpoint: string
): { entries: Row[]; collected: string } | null {
  if (!row) return null;

  const d = object(
    typeof row.raw_response === 'string'
      ? JSON.parse(row.raw_response)
      : row.raw_response
  );

  const time = new Date(String(row.saved_at_utc));

  if (
    row.endpoint !== endpoint ||
    row.meeting_id != null ||
    d.statusCode !== 200 ||
    d.error ||
    d.errors ||
    !Array.isArray(d.payLoad) ||
    !Number.isFinite(time.getTime())
  ) {
    throw new Error('Invalid ' + endpoint + ' snapshot');
  }

  return {
    entries: d.payLoad.map(object),
    collected: time.toISOString(),
  };
}

export function attachEvidence(
  p: ReturnType<typeof translateMeeting>,
  scratch?: Row,
  condition?: Row
) {
  const mid = p.meeting.provider_meeting_id;
  const date = p.meeting.meeting_date;
  const track = p.meeting.meeting_name;

  const warnings: string[] = [];

  let rating: string | null = null;
  let scratchTime: string | null = null;
  let conditionTime: string | null = null;
  let providerUpdate: string | null = null;
  let conditionProvisional = false;

  try {
    const c = payload(condition, 'conditions');

    if (!c) {
      warnings.push('No conditions snapshot available');
    } else {
      conditionTime = c.collected;

      const matches = c.entries.filter(
        x => String(x.meetingId) === mid
      );

      if (matches.length > 1) {
        throw new Error(
          'Duplicate meeting conditions in latest snapshot'
        );
      }

      if (matches.length === 0) {
        rating = 'Good';
        conditionProvisional = true;
      } else {
        const x = matches[0];

        if (
          String(x.meetingDate).slice(0, 10) !== date ||
          x.track !== track
        ) {
          throw new Error('Condition identity mismatch');
        }

        if (x.abandonded !== false) {
          throw new Error(
            'Meeting abandoned or abandonment status unknown'
          );
        }

        const kind = String(
          x.trackCondition ?? ''
        ).trim();

        const num = String(
          x.trackConditionNumber ?? ''
        );

        if (
          [
            '',
            'Unknown',
            'Not Available',
            'TBA',
          ].includes(kind)
        ) {
          rating = 'Good';
          conditionProvisional = true;
        } else if (
          [
            'Good',
            'Soft',
            'Heavy',
            'Synthetic',
            'Firm',
          ].includes(kind)
        ) {
          rating =
            kind +
            (/^(?:[1-9]|10)$/.test(num)
              ? ' ' + num
              : '');

          providerUpdate =
            typeof x.lastUpdate === 'string'
              ? x.lastUpdate
              : null;
        } else {
          throw new Error('Unknown track rating');
        }
      }
    }

    if (conditionProvisional) {
      console.warn(
        'Punting Form provisional Good condition',
        {
          meetingId: mid,
          meetingDate: date,
          track,
          conditionsCollectedUtc: conditionTime,
        }
      );
    }
  } catch (e) {
    warnings.push(
      e instanceof Error
        ? e.message
        : 'Invalid conditions evidence'
    );
  }

  // Resolve exact-ID and verified zero-ID scratchings.

  try {
    const snapshot = payload(scratch, 'scratchings');

    if (!snapshot) {
      warnings.push('No scratchings snapshot available');
    } else {
      scratchTime = snapshot.collected;

      const expectedDate = date
        .split('-')
        .reverse()
        .join('-');

      const warningsBeforeScratch = warnings.length;
      const matched = new Set<string>();

      const updates: {
        entry: Row;
        raceId: string;
        runnerId: string;
        raceNo: string;
        tabNo: string;
        zeroIds: boolean;
      }[] = [];

      for (const x of snapshot.entries) {
        if (positiveIdentity(x.meetingId) !== mid) {

          // A conflicting meeting identity must not be
          // silently ignored if the track and date match.

          if (
            x.track === track &&
            x.meetingDate === expectedDate
          ) {
            warnings.push(
              'Unmatched scratching race or meeting identity'
            );
          }

          continue;
        }

        const raceNo = positiveIdentity(x.raceNo);
        const tabNo = positiveIdentity(x.tabNo);

        if (
          x.track !== track ||
          x.meetingDate !== expectedDate ||
          raceNo === null ||
          tabNo === null
        ) {
          warnings.push(
            'Unmatched scratching race or meeting identity'
          );

          continue;
        }

        const zeroIds =
          (x.raceId === 0 || x.raceId === '0') &&
          (x.runnerId === 0 || x.runnerId === '0');

        const suppliedRaceId = positiveIdentity(x.raceId);
        const suppliedRunnerId = positiveIdentity(x.runnerId);

        // Do not allow partial zero IDs, missing IDs
        // or malformed positive IDs.

        if (
          !zeroIds &&
          (
            suppliedRaceId === null ||
            suppliedRunnerId === null
          )
        ) {
          warnings.push(
            'Invalid scratching provider identity'
          );

          continue;
        }

        const races = p.races.filter(
          r =>
            positiveIdentity(r.race.race_number) ===
            raceNo
        );

        if (races.length !== 1) {
          warnings.push(
            'Missing or ambiguous scratching race identity'
          );

          continue;
        }

        const r = races[0];

        const raceId = positiveIdentity(
          r.race.provider_race_id
        );

        if (
          raceId === null ||
          positiveIdentity(
            r.race.provider_meeting_id
          ) !== mid ||
          p.races.filter(
            item =>
              positiveIdentity(
                item.race.provider_race_id
              ) === raceId
          ).length !== 1 ||
          (!zeroIds && suppliedRaceId !== raceId)
        ) {
          warnings.push(
            'Unmatched scratching race or meeting identity'
          );

          continue;
        }

        const groups = [
          {
            provenance: r.provenance,
            entries: r.runners_json_preview,
          },
          {
            provenance: r.emergency_provenance,
            entries: r.emergency_runners_preview,
          },
        ];

        if (
          groups.some(
            g =>
              g.provenance.length !==
              g.entries.length
          )
        ) {
          warnings.push(
            'Scratching runner provenance mismatch'
          );

          continue;
        }

        const field = groups.flatMap(g =>
          g.provenance.map((prov, i) => ({
            prov,
            entry: g.entries[i],
          }))
        );

        const candidates = field.filter(
          item =>
            positiveIdentity(
              item.prov.runner_number
            ) === tabNo
        );

        // The TAB number must identify exactly one
        // ordinary or emergency runner.

        if (candidates.length !== 1) {
          warnings.push(
            'Missing or ambiguous scratching runner identity'
          );

          continue;
        }

        const candidate = candidates[0];

        const runnerId = positiveIdentity(
          candidate.prov.provider_runner_id
        );

        if (
          runnerId === null ||
          positiveIdentity(
            candidate.entry.runner_number
          ) !== tabNo ||
          field.filter(
            item =>
              positiveIdentity(
                item.prov.provider_runner_id
              ) === runnerId
          ).length !== 1 ||
          (!zeroIds && suppliedRunnerId !== runnerId)
        ) {
          warnings.push(
            'Unmatched scratching runner identity'
          );

          continue;
        }

        // Deduplicate using resolved provider IDs,
        // never the raw zero-ID values.

        const key = raceId + ':' + runnerId;

        if (matched.has(key)) {
          warnings.push(
            'Duplicate scratching evidence'
          );

          continue;
        }

        matched.add(key);

        updates.push({
          entry: candidate.entry,
          raceId,
          runnerId,
          raceNo,
          tabNo,
          zeroIds,
        });
      }

      // Apply no scratching changes if any evidence
      // for this meeting failed identity validation.

      if (warnings.length === warningsBeforeScratch) {
        for (const update of updates) {
          update.entry.scratching_status_preview =
            'SCRATCHED (snapshot)';

          if (update.zeroIds) {
            console.info(
              'Punting Form zero-ID scratching resolved',
              {
                meetingId: mid,
                raceId: update.raceId,
                runnerId: update.runnerId,
                raceNumber: update.raceNo,
                tabNumber: update.tabNo,
              }
            );
          }
        }
      }
    }
  } catch (e) {
    warnings.push(
      e instanceof Error
        ? e.message
        : 'Invalid scratching evidence'
    );
  }

  // Resolve barrier inconsistencies only after scratching
  // evidence has been successfully applied.

  if (scratchTime && warnings.length === 0) {
    for (const race of p.races) {
      const allRunners = [
        ...race.runners_json_preview,
        ...race.emergency_runners_preview,
      ];

      const activeRunners = allRunners.filter(
        runner =>
          runner.scratching_status_preview !==
          'SCRATCHED (snapshot)'
      );

      const validDraw = (
        entries: Record<string, any>[],
        field: string
      ): boolean => {
        const barriers = entries.map(
          runner => Number(runner[field])
        );

        return (
          barriers.every(
            barrier =>
              Number.isSafeInteger(barrier) &&
              barrier > 0
          ) &&
          new Set(barriers).size === barriers.length
        );
      };

      const raceNumber = race.race.race_number;

      // Keep the current provider barriers only when
      // every entered runner has a positive barrier
      // and the active field has a valid unique draw.

      const allBarriersPositive = allRunners.every(
        runner => {
          const barrier = Number(runner.barrier);

          return (
            Number.isSafeInteger(barrier) &&
            barrier > 0
          );
        }
      );

      if (
        allBarriersPositive &&
        validDraw(activeRunners, 'barrier')
      ) {
        continue;
      }

      // A fallback must be valid for the entire original
      // field, including scratched and emergency runners.

      if (!validDraw(allRunners, 'original_barrier')) {
        warnings.push(
          `Race ${raceNumber}: invalid current barrier draw and invalid original barrier draw`
        );

        continue;
      }

      // Apply the original draw consistently across the
      // entire race. Never mix current and original barriers.

      for (const runner of allRunners) {
        runner.barrier = String(
          Number(runner.original_barrier)
        );
      }

      race.warnings = race.warnings.filter(
        warning =>
          !warning.includes('duplicate barrier')
      );

      race.warnings.push(
        `Race ${raceNumber}: inconsistent adjusted barriers; original barrier draw used pending provider correction`
      );

      console.warn(
        'Punting Form original barrier fallback',
        {
          meetingId: mid,
          raceId: race.race.provider_race_id,
          raceNumber,
        }
      );
    }
  }

  return {
    ...p,
    meeting: {
      ...p.meeting,
      track_condition: rating,
      track_condition_provisional: conditionProvisional,
      scratchings_collected_utc: scratchTime,
      conditions_collected_utc: conditionTime,
      condition_provider_update: providerUpdate,
    },
    blockers: [...p.blockers, ...warnings],
  };
}
