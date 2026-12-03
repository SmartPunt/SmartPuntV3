import { translateMeeting } from './translate';
type Row = Record<string, unknown>;
function object(v: unknown): Row { if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('Invalid evidence object'); return v as Row; }
function payload(row: Row | undefined, endpoint: string): {entries: Row[]; collected: string} | null {
 if (!row) return null;
 const d=object(typeof row.raw_response==='string'?JSON.parse(row.raw_response):row.raw_response);
 const time=new Date(String(row.saved_at_utc));
 if(row.endpoint!==endpoint || row.meeting_id!=null || d.statusCode!==200 || d.error || d.errors || !Array.isArray(d.payLoad) || !Number.isFinite(time.getTime())) throw new Error('Invalid '+endpoint+' snapshot');
 return {entries:d.payLoad.map(object),collected:time.toISOString()};
}
export function attachEvidence(p: ReturnType<typeof translateMeeting>, scratch?: Row, condition?: Row) {
 const mid=p.meeting.provider_meeting_id, date=p.meeting.meeting_date, track=p.meeting.meeting_name;
 const warnings:string[]=[];
 let rating:string|null=null, scratchTime:string|null=null, conditionTime:string|null=null, providerUpdate:string|null=null;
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
         ['', 'Unknown', 'Not Available', 'TBA'].includes(kind)
       ) {
         rating = 'Good';
         conditionProvisional = true;
       } else if (
         ['Good', 'Soft', 'Heavy', 'Synthetic', 'Firm'].includes(kind)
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
 try {
 const a=payload(scratch,'scratchings');
 if(a){scratchTime=a.collected; const matched=new Set<string>(); const updates:Record<string,unknown>[]=[];
 for(const x of a.entries.filter(x=>String(x.meetingId)===mid)){
 const r=p.races.find(r=>r.race.provider_race_id===String(x.raceId));
 if(!r||x.track!==track||String(x.meetingDate)!==date.split('-').reverse().join('-')||Number(x.raceNo)!==r.race.race_number) {warnings.push('Unmatched scratching race or meeting identity');continue;}
 const groups=[[r.provenance,r.runners_json_preview],[r.emergency_provenance,r.emergency_runners_preview]];
 let found=false;
 for(const [prov,entries] of groups){const i=prov.findIndex(v=>String(v.provider_runner_id)===String(x.runnerId)&&Number(v.runner_number)===Number(x.tabNo)); if(i>=0){const key=String(x.raceId)+':'+String(x.runnerId); if(!matched.has(key)){matched.add(key);updates.push(entries[i]);}found=true;}}
 if(!found)warnings.push('Unmatched scratching runner '+String(x.runnerId));
 }
 for(const u of updates)u.scratching_status_preview='SCRATCHED (snapshot)';
 }else warnings.push('No scratchings snapshot available');
 }catch(e){warnings.push(e instanceof Error?e.message:'Invalid scratching evidence');}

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
         !warning.includes(
           'duplicate barrier'
         )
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
