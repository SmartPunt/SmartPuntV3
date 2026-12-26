"use server";

import { saturdayCandidates } from "@/lib/saturday-settlement-data";
import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { getCurrentProfile } from "@/lib/auth";
import {
  resolvePuntingFormRaceSchedule,
} from "@/lib/punting-form-race-schedule";
import { redirect } from "next/navigation";
import {
  findVaultLiveMatches,
} from "@/lib/vault-matching";
import {
  ensureVaultIntelligenceSnapshots,
} from "@/lib/vault-intelligence";
import {
  buildSmartPuntPowerRatings,
  summariseSmartPuntPowerRatings,
} from "@/lib/power-rating";
import {
  SMARTPUNT_SCORING_VERSION,
  calculateRaceConfidence,
  calculateRaceScores,
  getQualifiedCalculatorTip,
  type Horse,
  type Meeting,
  type Race,
  type Runner,
} from "@/lib/calculator/scoring";

function normaliseFormString(input: string | null | undefined): string {
  if (!input) return "";

  return input
    .toLowerCase()
    .replace(/[^0-9x]/g, "")   // keep numbers + x
    .replace(/10/g, "0")       // convert 10th+ to 0
    .slice(0, 6);
}

function buildUpdatedForm(existing: string | null, finishingPosition: number | null) {
  const cleaned = normaliseFormString(existing);

  if (finishingPosition === null || finishingPosition === undefined) {
    return cleaned;
  }

  let resultChar = "";

  if (finishingPosition === 1) resultChar = "1";
  else if (finishingPosition <= 9) resultChar = String(finishingPosition);
  else resultChar = "0"; // 10th+

  return (resultChar + cleaned).slice(0, 6);
}

type ActionResult = {
  success: boolean;
  error: string | null;
  meeting?: any;
  race?: any;
};

async function fetchAllRows<T>({
  pageSize = 1000,
  getPage,
}: {
  pageSize?: number;
  getPage: (
    from: number,
    to: number,
  ) => Promise<{ data: T[] | null; error: any }>;
}) {
  const allRows: T[] = [];
  let from = 0;

  while (true) {
    const to = from + pageSize - 1;
    const { data, error } = await getPage(from, to);

    if (error) {
      throw new Error(error.message || "Failed to fetch rows.");
    }

    const rows = data || [];
    allRows.push(...rows);

    if (rows.length < pageSize) {
      break;
    }

    from += pageSize;
  }

  return allRows;
}

async function requireAdmin() {
  const profile = await getCurrentProfile();

  if (!profile || profile.role !== "admin" || profile.status !== "active") {
    throw new Error("Unauthorized");
  }

  return profile;
}

async function requireRacingAdmin() {
  const profile = await getCurrentProfile();

  if (
    !profile ||
    !["admin", "staff_admin"].includes(profile.role) ||
    profile.status !== "active"
  ) {
    throw new Error("Unauthorized");
  }

  return profile;
}

function getServiceRoleHeaders() {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error(
      "Missing Supabase service role configuration in environment variables.",
    );
  }

  return {
    supabaseUrl,
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      "Content-Type": "application/json",
    },
  };
}

async function serviceRoleFetch(path: string, init?: RequestInit) {
  const { supabaseUrl, headers } = getServiceRoleHeaders();

  const response = await fetch(`${supabaseUrl}/rest/v1/${path}`, {
    ...init,
    headers: {
      ...headers,
      ...(init?.headers || {}),
    },
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(text || `Service role request failed for ${path}`);
  }

  const contentType = response.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    return response.json();
  }

  return null;
}

async function serviceRoleSelect(path: string) {
  return serviceRoleFetch(path, {
    method: "GET",
    headers: {
      Accept: "application/json",
    },
  });
}

async function protectedDelete(
  entity: "meeting" | "race" | "field" | "runner",
  id: number,
) {
  const profile = await requireRacingAdmin();

  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error("Invalid deletion identity.");
  }

  const result = await serviceRoleFetch(
    "rpc/smartpunt_protected_delete",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        p_entity: entity,
        p_id: id,
        p_actor: profile.id,
      }),
    },
  );

  if (
    !result ||
    result.success !== true ||
    result.entity !== entity ||
    Number(result.id) !== id
  ) {
    throw new Error(
      "Protected deletion could not be confirmed.",
    );
  }
}

/*
 * Protect Punting Form managed records from manual
 * deletion and destructive field rebuilding.
 */
async function getPuntingFormDeletionBlockReason(
  entity: "meeting" | "race" | "runner",
  id: number,
): Promise<string | null> {
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error("Invalid record identity.");
  }

  let path: string;

  if (entity === "meeting") {
    path =
      `pf_meeting_map?select=pf_meeting_id` +
      `&smartpunt_meeting_id=eq.${id}&limit=1`;
  } else if (entity === "race") {
    path =
      `pf_race_map?select=pf_race_id` +
      `&smartpunt_race_id=eq.${id}&limit=1`;
  } else {
    const runners = await serviceRoleSelect(
      `race_runners?select=race_id&id=eq.${id}&limit=1`,
    );

    if (!Array.isArray(runners)) {
      throw new Error(
        "Unable to verify runner ownership.",
      );
    }

    if (runners.length === 0) {
      return null;
    }

    const raceId = Number(runners[0].race_id);

    return getPuntingFormDeletionBlockReason(
      "race",
      raceId,
    );
  }

  const mappings = await serviceRoleSelect(path);

  if (!Array.isArray(mappings)) {
    throw new Error(
      "Unable to verify Punting Form ownership.",
    );
  }

  if (mappings.length === 0) {
    return null;
  }

  return (
    "This record is managed by Punting Form. " +
    "Manual deletion and field clearing are disabled " +
    "to protect its permanent provider identity. " +
    "Use scratching or supported editing options instead."
  );
}

/*
 * SMARTPUNT IN-APP SUBSCRIBER NOTIFICATIONS
 *
 * This is deliberately separate from the existing email-alert system.
 *
 * Rules:
 * - notifications report existing SmartPunt state only;
 * - they must never calculate tips, Vault matches or race intelligence;
 * - subscribers with no preference row receive the default ON behaviour;
 * - notification failure must never fail the underlying SmartPunt action;
 * - subscriber pages will later perform only small indexed reads from
 *   subscriber_notifications.
 */

type SubscriberNotificationType =
  | "maverick_tip"
  | "race_day_started"
  | "conditions_changed"
  | "vault_matches_today";

type SubscriberNotificationPreferenceRow = {
  user_id: string;
  maverick_tips_enabled: boolean | null;
  race_day_started_enabled: boolean | null;
  conditions_changed_enabled: boolean | null;
  vault_matches_today_enabled: boolean | null;
};

function isSubscriberNotificationEnabled(
  type: SubscriberNotificationType,
  preference:
    | SubscriberNotificationPreferenceRow
    | null,
) {
  /*
   * No preference row means use SmartPunt defaults:
   * all four in-app notification categories are ON.
   */
  if (!preference) {
    return true;
  }

  if (type === "maverick_tip") {
    return preference.maverick_tips_enabled !== false;
  }

  if (type === "race_day_started") {
    return preference.race_day_started_enabled !== false;
  }

  if (type === "conditions_changed") {
    return preference.conditions_changed_enabled !== false;
  }

  if (type === "vault_matches_today") {
    return preference.vault_matches_today_enabled !== false;
  }

  return false;
}

async function createSubscriberInAppNotifications({
  type,
  title,
  message,
  link = null,
  raceId = null,
  meetingId = null,
  userIds = null,
}: {
  type: SubscriberNotificationType;
  title: string;
  message: string;
  link?: string | null;
  raceId?: number | null;
  meetingId?: number | null;
  userIds?: string[] | null;
}) {
  const requestedUserIds =
    userIds && userIds.length
      ? Array.from(
          new Set(
            userIds
              .map((userId) =>
                String(userId || "").trim(),
              )
              .filter(Boolean),
          ),
        )
      : null;

  const subscriberRows = (await serviceRoleSelect(
    "profiles?select=id&role=in.(user,admin,staff_admin)&status=eq.active",
  )) as Array<{
    id: string;
  }> | null;

  const subscribers = (subscriberRows || []).filter(
    (subscriber) =>
      !requestedUserIds ||
      requestedUserIds.includes(
        String(subscriber.id),
      ),
  );

  if (!subscribers.length) {
    return {
      created: 0,
    };
  }

  const preferenceRows = (await serviceRoleSelect(
    "subscriber_notification_preferences?select=user_id,maverick_tips_enabled,race_day_started_enabled,conditions_changed_enabled,vault_matches_today_enabled",
  )) as SubscriberNotificationPreferenceRow[] | null;

  const preferenceByUserId = new Map(
    (preferenceRows || []).map((preference) => [
      String(preference.user_id),
      preference,
    ]),
  );

  const now = new Date().toISOString();

  const notifications = subscribers
    .filter((subscriber) =>
      isSubscriberNotificationEnabled(
        type,
        preferenceByUserId.get(
          String(subscriber.id),
        ) || null,
      ),
    )
    .map((subscriber) => ({
      user_id: String(subscriber.id),

      notification_type: type,

      title,
      message,

      link,

      race_id:
        raceId !== null &&
        raceId !== undefined
          ? Number(raceId)
          : null,

      meeting_id:
        meetingId !== null &&
        meetingId !== undefined
          ? Number(meetingId)
          : null,

      is_read: false,
      read_at: null,

      created_at: now,
    }));

  if (!notifications.length) {
    return {
      created: 0,
    };
  }

  /*
   * Keep inserts bounded so subscriber growth never produces
   * one enormous REST payload.
   *
   * This runs from the admin action, not from subscriber page loads.
   */
  const batchSize = 250;

  for (
    let index = 0;
    index < notifications.length;
    index += batchSize
  ) {
    await serviceRoleFetch(
      "subscriber_notifications",
      {
        method: "POST",
        headers: {
          Prefer: "return=minimal",
        },
        body: JSON.stringify(
          notifications.slice(
            index,
            index + batchSize,
          ),
        ),
      },
    );
  }

  return {
    created: notifications.length,
  };
}

/*
 * SMARTPUNT DAILY VAULT NOTIFICATION PROCESSOR
 *
 * IMPORTANT:
 * - runs from admin / Race Day work, never subscriber page loads;
 * - uses the same authoritative Vault matcher as The Vault;
 * - stores genuine Vault matches before notifying;
 * - targets only affected active subscribers;
 * - creates a maximum of one Vault summary notification
 *   per subscriber per Perth day;
 * - if later meetings add more matches, the existing
 *   daily notification is updated instead of duplicated.
 */
async function processVaultMatchesTodayNotifications({
  meetingDate,
}: {
  meetingDate: string;
}) {
  const today = perthTodayDateString();

  const tomorrowDate = new Date(
    `${today}T12:00:00.000Z`,
  );

  tomorrowDate.setUTCDate(
    tomorrowDate.getUTCDate() + 1,
  );

  const tomorrow =
    tomorrowDate
      .toISOString()
      .slice(0, 10);
  /*
   * Prepare Vault matches and intelligence for today's
   * or tomorrow's released meetings.
   *
   * Daily subscriber alerts remain restricted to today.
   * Never process dates outside this two-day window.
   */
  const targetDate = String(meetingDate);

  if (targetDate !== today && targetDate !== tomorrow) {
    return {
      matchedUsers: 0,
      storedMatches: 0,
      createdNotifications: 0,
      updatedNotifications: 0,
    };
  }
  /*
   * Only meetings already released to subscribers
   * are eligible for today's Vault notification.
   */
  const releasedMeetings =
    (await serviceRoleSelect(
      `meetings?select=id,meeting_name,meeting_date,track_condition,calculator_released_at` +
        `&meeting_date=eq.${encodeURIComponent(
          targetDate,
        )}` +
        `&calculator_released_at=not.is.null`,
    )) as any[] | null;

  const currentMeetings =
    releasedMeetings || [];

  if (!currentMeetings.length) {
    return {
      matchedUsers: 0,
      storedMatches: 0,
      createdNotifications: 0,
      updatedNotifications: 0,
    };
  }

  const meetingIds = Array.from(
    new Set(
      currentMeetings
        .map((meeting) =>
          Number(meeting.id),
        )
        .filter(Boolean),
    ),
  );

  const currentRaces =
    (await serviceRoleSelect(
      `races?select=id,meeting_id,race_number,race_name,distance_m,status` +
        `&meeting_id=${buildInFilter(
          meetingIds,
        )}` +
        `&status=eq.published`,
    )) as any[] | null;

  const races =
    currentRaces || [];

  if (!races.length) {
    return {
      matchedUsers: 0,
      storedMatches: 0,
      createdNotifications: 0,
      updatedNotifications: 0,
    };
  }

  const raceIds = Array.from(
    new Set(
      races
        .map((race) =>
          Number(race.id),
        )
        .filter(Boolean),
    ),
  );

  const currentRunners =
    (await serviceRoleSelect(
      `race_runners?select=id,race_id,horse_id,runner_number,jockey_name,trainer_name,barrier,weight_kg,apprentice_claim_kg,scratched,track_form_last_6,distance_form_last_6,import_good_record,import_soft_record,import_heavy_record,import_synthetic_record` +
        `&race_id=${buildInFilter(
          raceIds,
        )}`,
    )) as any[] | null;

  const runners =
    currentRunners || [];

  if (!runners.length) {
    return {
      matchedUsers: 0,
      storedMatches: 0,
      createdNotifications: 0,
      updatedNotifications: 0,
    };
  }

  const horseIds = Array.from(
    new Set(
      runners
        .map((runner) =>
          Number(runner.horse_id),
        )
        .filter(Boolean),
    ),
  );

  const [
    horseRows,
    alertRows,
    subscriberRows,
    preferenceRows,
  ] = await Promise.all([
    horseIds.length
      ? serviceRoleSelect(
          `horses?select=id,horse_name` +
            `&id=${buildInFilter(
              horseIds,
            )}`,
        )
      : Promise.resolve([]),

    serviceRoleSelect(
      `vault_alerts?select=id,user_id,alert_name,alert_type,horse_id,target_name,enabled,jockey_names,trainer_names,track_names,distance_buckets,track_conditions,min_effective_barrier,max_effective_barrier` +
        `&enabled=eq.true` +
        `&alert_type=eq.horse`,
    ),

    serviceRoleSelect(
      "profiles?select=id&role=in.(user,admin,staff_admin)&status=eq.active",
    ),

    serviceRoleSelect(
      "subscriber_notification_preferences?select=user_id,maverick_tips_enabled,race_day_started_enabled,conditions_changed_enabled,vault_matches_today_enabled",
    ),
  ]);

  const activeSubscriberIds =
    new Set(
      (
        (subscriberRows || []) as Array<{
          id: string;
        }>
      ).map((subscriber) =>
        String(subscriber.id),
      ),
    );

  const alerts = (
    (alertRows || []) as any[]
  ).filter((alert) =>
    activeSubscriberIds.has(
      String(alert.user_id),
    ),
  );

  if (!alerts.length) {
    return {
      matchedUsers: 0,
      storedMatches: 0,
      createdNotifications: 0,
      updatedNotifications: 0,
    };
  }

  /*
   * This is the SAME matching engine used by
   * syncVaultNotifications / The Vault.
   */
  const liveMatches =
    findVaultLiveMatches({
      alerts,
      liveData: {
        dayDates: {
          today,
          tomorrow,
        },
        currentMeetings,
        currentRaces: races,
        currentRunners: runners,
        horses:
          (horseRows || []) as any[],
      },
    });

  if (!liveMatches.length) {
    return {
      matchedUsers: 0,
      storedMatches: 0,
      createdNotifications: 0,
      updatedNotifications: 0,
    };
  }

  const now =
    new Date().toISOString();

  /*
   * Persist the genuine Vault matches first.
   * This means the notification reports stored
   * SmartPunt state rather than inventing its own state.
   */
  const vaultRows =
    liveMatches.map((match) => ({
      alert_id:
        Number(match.alert.id),

      race_id:
        Number(match.race.id),

      race_runner_id:
        Number(match.runner.id),

      horse_id:
        Number(match.runner.horse_id),

      meeting_date:
        String(
          match.meeting.meeting_date,
        ),

      matched_rules:
        match.matchedRules,

      last_matched_at:
        now,

      updated_at:
        now,
    }));

  const batchSize = 250;

  for (
    let index = 0;
    index < vaultRows.length;
    index += batchSize
  ) {
    await serviceRoleFetch(
      "vault_notifications?on_conflict=alert_id,race_runner_id",
      {
        method: "POST",
        headers: {
          Prefer:
            "resolution=merge-duplicates,return=minimal",
        },
        body: JSON.stringify(
          vaultRows.slice(
            index,
            index + batchSize,
          ),
        ),
      },
    );
  }

  /*
   * SMARTPUNT VAULT INTELLIGENCE
   *
   * Genuine Vault matches have now been stored.
   *
   * Generate one shared historical intelligence snapshot for each
   * unique matched race runner from this trusted Race Day workflow.
   *
   * IMPORTANT:
   * - this runs from admin / Race Day work only;
   * - subscriber page loads never generate intelligence;
   * - the worker uses service-role database access;
   * - same-day results are excluded from historical evidence;
   * - this does not call or alter the SmartPunt Calculator;
   * - intelligence failure must not undo genuine Vault matches or
   *   prevent the subscriber's Vault notification from being created.
   */
  try {
    await ensureVaultIntelligenceSnapshots(
      liveMatches,
    );

    console.log(
      "Race Day Vault Intelligence processing completed:",
      {
        matchedRunners:
          new Set(
            liveMatches.map((match) =>
              Number(match.runner.id),
            ),
          ).size,
      },
    );
  } catch (vaultIntelligenceError) {
    console.error(
      "Race Day Vault Intelligence processing failed:",
      vaultIntelligenceError,
    );
  }
  /*
   * Tomorrow's Vault matches and intelligence are now
   * prepared, but "Vault Matches Today" notifications
   * must only be sent on the actual racing day.
   */
  if (targetDate !== today) {
    return {
      matchedUsers: new Set(
        liveMatches.map((match) =>
          String(match.alert.user_id),
        ),
      ).size,
      storedMatches: liveMatches.length,
      createdNotifications: 0,
      updatedNotifications: 0,
    };
  }
  /*
   * Count unique matched runners per subscriber.
   *
   * A subscriber may have more than one Vault rule
   * matching the same horse/race. That should still
   * read as one horse racing today.
   */
  const matchedRunnerIdsByUser =
    new Map<string, Set<number>>();

  liveMatches.forEach((match) => {
    const userId =
      String(
        match.alert.user_id || "",
      ).trim();

    if (!userId) {
      return;
    }

    const existing =
      matchedRunnerIdsByUser.get(
        userId,
      ) || new Set<number>();

    existing.add(
      Number(match.runner.id),
    );

    matchedRunnerIdsByUser.set(
      userId,
      existing,
    );
  });

  const preferenceByUserId =
    new Map(
      (
        (preferenceRows || []) as SubscriberNotificationPreferenceRow[]
      ).map((preference) => [
        String(preference.user_id),
        preference,
      ]),
    );

  const affectedUsers =
    Array.from(
      matchedRunnerIdsByUser.entries(),
    )
      .filter(([userId]) =>
        activeSubscriberIds.has(userId),
      )
      .filter(([userId]) =>
        isSubscriberNotificationEnabled(
          "vault_matches_today",
          preferenceByUserId.get(
            userId,
          ) || null,
        ),
      );

  if (!affectedUsers.length) {
    return {
      matchedUsers: 0,
      storedMatches:
        liveMatches.length,
      createdNotifications: 0,
      updatedNotifications: 0,
    };
  }

  /*
   * Australia/Perth is UTC+8 and has no daylight saving.
   * Convert today's Perth midnight to UTC so we can
   * find an existing daily notification accurately.
   */
  const perthDayStart =
    zonedDateTimeToUtcIso(
      today,
      "00:00",
      "Australia/Perth",
    );

  if (!perthDayStart) {
    throw new Error(
      "Could not calculate the Perth Vault notification date.",
    );
  }

  const perthDayEndDate =
    new Date(perthDayStart);

  perthDayEndDate.setUTCDate(
    perthDayEndDate.getUTCDate() + 1,
  );

  const perthDayEnd =
    perthDayEndDate.toISOString();

  const existingDailyRows =
    (await serviceRoleSelect(
      `subscriber_notifications?select=id,user_id,message,is_read,created_at` +
        `&notification_type=eq.vault_matches_today` +
        `&created_at=gte.${encodeURIComponent(
          perthDayStart,
        )}` +
        `&created_at=lt.${encodeURIComponent(
          perthDayEnd,
        )}`,
    )) as Array<{
      id: number;
      user_id: string;
      message: string | null;
      is_read: boolean | null;
      created_at: string;
    }> | null;

  const existingByUserId =
    new Map(
      (existingDailyRows || []).map(
        (notification) => [
          String(
            notification.user_id,
          ),
          notification,
        ],
      ),
    );

  const newNotifications: Array<{
    user_id: string;
    notification_type: SubscriberNotificationType;
    title: string;
    message: string;
    link: string;
    race_id: null;
    meeting_id: null;
    is_read: boolean;
    read_at: null;
    created_at: string;
  }> = [];

  let updatedNotifications = 0;

  for (const [
    userId,
    matchedRunnerIds,
  ] of affectedUsers) {
    const matchCount =
      matchedRunnerIds.size;

    const message =
      matchCount === 1
        ? "You have 1 Vault horse racing today. Open The Vault to see your match."
        : `You have ${matchCount} Vault horses racing today. Open The Vault to see your matches.`;

    const existing =
      existingByUserId.get(userId);

    if (existing) {
      /*
       * A later meeting may add more matches.
       * Update today's existing summary rather than
       * create a duplicate notification.
       */
      if (
        String(existing.message || "") !==
        message
      ) {
        await serviceRolePatch(
          `subscriber_notifications?id=eq.${Number(
            existing.id,
          )}`,
          {
            title:
              "Vault Matches Today",

            message,

            link:
              "/the-vault",

            race_id:
              null,

            meeting_id:
              null,

            /*
             * New information has arrived, so surface
             * the updated daily summary as unread again.
             */
            is_read:
              false,

            read_at:
              null,
          },
        );

        updatedNotifications += 1;
      }

      continue;
    }

    newNotifications.push({
      user_id:
        userId,

      notification_type:
        "vault_matches_today",

      title:
        "Vault Matches Today",

      message,

      link:
        "/the-vault",

      race_id:
        null,

      meeting_id:
        null,

      is_read:
        false,

      read_at:
        null,

      created_at:
        now,
    });
  }

  for (
    let index = 0;
    index < newNotifications.length;
    index += batchSize
  ) {
    await serviceRoleFetch(
      "subscriber_notifications",
      {
        method: "POST",
        headers: {
          Prefer:
            "return=minimal",
        },
        body: JSON.stringify(
          newNotifications.slice(
            index,
            index + batchSize,
          ),
        ),
      },
    );
  }

  return {
    matchedUsers:
      affectedUsers.length,

    storedMatches:
      liveMatches.length,

    createdNotifications:
      newNotifications.length,

    updatedNotifications,
  };
}

export async function getCalculatorSuccessStatsAction({
  from,
  to,
}: {
  from: string;
  to: string;
}) {
  try {
    const profile = await getCurrentProfile();

    if (!profile || profile.status !== "active") {
      return {
        success: false,
        error: "Unauthorized",
        total: 0,
        successful: 0,
        percentage: 0,
      };
    }

    const datePattern = /^\d{4}-\d{2}-\d{2}$/;

    if (
      !datePattern.test(from) ||
      !datePattern.test(to)
    ) {
      return {
        success: false,
        error: "A valid date range is required.",
        total: 0,
        successful: 0,
        percentage: 0,
      };
    }

    const rows = (await serviceRoleSelect(
      `calculator_predictions?select=id,smartpunt_tip_type,won,placed,finishing_position,settled_at,is_smartpunt_tip&is_smartpunt_tip=eq.true&smartpunt_tip_type=in.(Win,Place)&settled_at=not.is.null`,
    )) as Array<{
      id: number;
      smartpunt_tip_type: string | null;
      won: boolean | null;
      placed: boolean | null;
      finishing_position: number | null;
      settled_at: string | null;
      is_smartpunt_tip: boolean | null;
    }> | null;

    function getPerthDateKey(
      value: string | null | undefined,
    ) {
      if (!value) return null;

      const date = new Date(value);

      if (Number.isNaN(date.getTime())) {
        return null;
      }

      return new Intl.DateTimeFormat("en-CA", {
        timeZone: "Australia/Perth",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(date);
    }

    const rangeRows = (rows || []).filter((row) => {
      const settledDate =
        getPerthDateKey(row.settled_at);

      if (!settledDate) return false;

      return (
        settledDate >= from &&
        settledDate <= to
      );
    });

    const successful = rangeRows.filter((row) => {
      const betType = String(
        row.smartpunt_tip_type || "",
      )
        .trim()
        .toLowerCase();

      if (betType === "place") {
        return row.placed === true;
      }

      return (
        row.won === true ||
        Number(row.finishing_position || 0) === 1
      );
    }).length;

    const total = rangeRows.length;

    return {
      success: true,
      error: null,
      total,
      successful,
      percentage:
        total > 0
          ? (successful / total) * 100
          : 0,
    };
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error
          ? error.message
          : "Failed to load Calculator success statistics.",
      total: 0,
      successful: 0,
      percentage: 0,
    };
  }
}
async function serviceRolePatch(path: string, body: Record<string, unknown>) {
  await serviceRoleFetch(path, {
    method: "PATCH",
    headers: {
      Prefer: "return=minimal",
    },
    body: JSON.stringify(body),
  });
}

async function serviceRoleDelete(path: string) {
  await serviceRoleFetch(path, {
    method: "DELETE",
    headers: {
      Prefer: "return=minimal",
    },
  });
}

function getZonedParts(date: Date, timeZone: string) {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });

  const parts = formatter.formatToParts(date);

  const get = (type: string) => {
    const value = parts.find((part) => part.type === type)?.value;
    if (!value) throw new Error(`Missing ${type}`);
    return Number(value);
  };

  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour"),
    minute: get("minute"),
    second: get("second"),
  };
}

function zonedDateTimeToUtcIso(
  raceDate: string,
  raceTime: string,
  timeZone: string,
): string | null {
  if (!raceDate || !raceTime || !timeZone) return null;

  const [year, month, day] = raceDate.split("-").map(Number);
  const [hour, minute] = raceTime.split(":").map(Number);

  if (!year || !month || !day || Number.isNaN(hour) || Number.isNaN(minute)) {
    return null;
  }

  const desiredLocalAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0);
  let utcGuess = desiredLocalAsUtc;

  for (let i = 0; i < 3; i += 1) {
    const parts = getZonedParts(new Date(utcGuess), timeZone);
    const zonedAsUtc = Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second,
    );

    const diff = desiredLocalAsUtc - zonedAsUtc;
    utcGuess += diff;

    if (diff === 0) break;
  }

  return new Date(utcGuess).toISOString();
}

function normaliseHorseName(value: string) {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

export async function searchRaceBuilderHorsesAction(
  query: string,
): Promise<{
  success: boolean;
  error: string | null;
  horses: Array<{
    id: number;
    horse_name: string;
    normalised_name: string;
    sex: string | null;
    age: number | null;
    career_prize_money: number | null;
    created_at: string;
    updated_at: string;
  }>;
}> {
  try {
    await requireRacingAdmin();

    const searchTerm = String(query || "")
      .replace(/\s+/g, " ")
      .trim();

    if (searchTerm.length < 2) {
      return {
        success: true,
        error: null,
        horses: [],
      };
    }

    const supabase = await createClient();

    const { data, error } = await supabase
      .from("horses")
      .select(
        "id, horse_name, normalised_name, sex, age, career_prize_money, created_at, updated_at",
      )
      .ilike("horse_name", `%${searchTerm}%`)
      .order("horse_name", { ascending: true })
      .limit(8);

    if (error) {
      return {
        success: false,
        error: error.message,
        horses: [],
      };
    }

    return {
      success: true,
      error: null,
      horses: (data || []).map((horse) => ({
        id: Number(horse.id),
        horse_name: String(horse.horse_name || ""),
        normalised_name: String(horse.normalised_name || ""),
        sex: horse.sex ? String(horse.sex) : null,
        age:
          horse.age !== null && horse.age !== undefined
            ? Number(horse.age)
            : null,
        career_prize_money:
          horse.career_prize_money !== null &&
          horse.career_prize_money !== undefined
            ? Number(horse.career_prize_money)
            : null,
        created_at: String(horse.created_at || ""),
        updated_at: String(horse.updated_at || ""),
      })),
    };
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error
          ? error.message
          : "Failed to search horses.",
      horses: [],
    };
  }
}
function normaliseImportedForm(value: string) {
  return String(value || "")
    .trim()
    .replace(/[^0-9xX]/g, "")
    .split("")
    .reverse()
    .slice(0, 6)
    .join("");
}
function parseImportedPrizeMoney(value: string | null | undefined) {
  const cleaned = String(value || "")
    .replace(/[^0-9.]/g, "")
    .trim();

  if (!cleaned) return null;

  const amount = Number(cleaned);

  return Number.isFinite(amount) && amount >= 0 ? amount : null;
}

function updateFormStringWithResult(
  existing: string | null,
  finishingPosition: number | null,
) {
  if (!existing && (finishingPosition === null || finishingPosition === undefined)) {
    return "";
  }

  // Clean existing form (keep digits + x only)
  const cleaned = (existing || "")
    .toLowerCase()
    .replace(/[^0-9x]/g, "")
    .slice(0, 6);

  if (finishingPosition === null || finishingPosition === undefined) {
    return cleaned;
  }

  let resultChar = "";

  if (finishingPosition === 1) resultChar = "1";
  else if (finishingPosition <= 9) resultChar = String(finishingPosition);
  else resultChar = "0"; // 10th+

  // prepend and cap to 6 characters
  return (resultChar + cleaned).slice(0, 6);
}
function updateStatRecordWithResult(
  existingRecord: string | null,
  finishingPosition: number,
) {
  const cleaned = String(existingRecord || "").trim();
  const match = cleaned.match(/^(\d+):(\d+),(\d+),(\d+)$/);

  const runs = match ? Number(match[1]) : 0;
  const wins = match ? Number(match[2]) : 0;
  const seconds = match ? Number(match[3]) : 0;
  const thirds = match ? Number(match[4]) : 0;

  const validFinish =
    Number.isFinite(finishingPosition) && finishingPosition > 0;

  if (!validFinish) {
    return `${runs}:${wins},${seconds},${thirds}`;
  }

  const nextRuns = runs + 1;
  const nextWins = wins + (finishingPosition === 1 ? 1 : 0);
  const nextSeconds = seconds + (finishingPosition === 2 ? 1 : 0);
  const nextThirds = thirds + (finishingPosition === 3 ? 1 : 0);

  return `${nextRuns}:${nextWins},${nextSeconds},${nextThirds}`;
}
function normaliseTrackStatName(value: string | null | undefined) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim();
}

async function updateHorseTrackStat({
  supabase,
  horseId,
  trackName,
  finishingPosition,
  now,
}: {
  supabase: any;
  horseId: number;
  trackName: string | null | undefined;
  finishingPosition: number;
  now: string;
}) {
  const cleanedTrackName = normaliseTrackStatName(trackName);

  if (!horseId || !cleanedTrackName || !Number.isFinite(finishingPosition)) {
    return;
  }

  const { data: existing, error: existingError } = await supabase
    .from("horse_track_stats")
    .select("id, runs, wins, seconds, thirds")
    .eq("horse_id", horseId)
    .eq("track_name", cleanedTrackName)
    .maybeSingle();

  if (existingError) {
    throw new Error(existingError.message);
  }

  const currentRuns = Number(existing?.runs || 0);
  const currentWins = Number(existing?.wins || 0);
  const currentSeconds = Number(existing?.seconds || 0);
  const currentThirds = Number(existing?.thirds || 0);

  const payload = {
    horse_id: horseId,
    track_name: cleanedTrackName,
    runs: currentRuns + 1,
    wins: currentWins + (finishingPosition === 1 ? 1 : 0),
    seconds: currentSeconds + (finishingPosition === 2 ? 1 : 0),
    thirds: currentThirds + (finishingPosition === 3 ? 1 : 0),
    updated_at: now,
  };

  const { error: upsertError } = await supabase
    .from("horse_track_stats")
    .upsert(payload, {
      onConflict: "horse_id,track_name",
    });

  if (upsertError) {
    throw new Error(upsertError.message);
  }
}
function getDistanceBucket(
  distance: number | null | undefined,
): string | null {
  const value = Number(distance);

  if (!Number.isFinite(value) || value <= 0) {
    return null;
  }


if (value < 1000) return "Under 1000m";
if (value < 1200) return "1000-1199";
if (value < 1400) return "1200-1399";
if (value < 1600) return "1400-1599";
if (value < 1800) return "1600-1799";
if (value < 2200) return "1800-2199";

return "2200+";
}

async function updateHorseDistanceStat({
  supabase,
  horseId,
  distance,
  finishingPosition,
  now,
}: {
  supabase: any;
  horseId: number;
  distance: number | null | undefined;
  finishingPosition: number;
  now: string;
}) {
const distanceBucket = getDistanceBucket(distance);

if (
  !horseId ||
  !distanceBucket ||
  !Number.isFinite(finishingPosition)
) {
  return;
}

  const { data: existing, error: existingError } = await supabase
    .from("horse_distance_stats")
    .select("id, runs, wins, seconds, thirds")
    .eq("horse_id", horseId)
    .eq("distance_bucket", distanceBucket)
    .maybeSingle();

  if (existingError) {
    throw new Error(existingError.message);
  }

  const currentRuns = Number(existing?.runs || 0);
  const currentWins = Number(existing?.wins || 0);
  const currentSeconds = Number(existing?.seconds || 0);
  const currentThirds = Number(existing?.thirds || 0);

  const payload = {
    horse_id: horseId,
    distance_bucket: distanceBucket,
    runs: currentRuns + 1,
    wins: currentWins + (finishingPosition === 1 ? 1 : 0),
    seconds: currentSeconds + (finishingPosition === 2 ? 1 : 0),
    thirds: currentThirds + (finishingPosition === 3 ? 1 : 0),
    updated_at: now,
  };

  const { error: upsertError } = await supabase
    .from("horse_distance_stats")
    .upsert(payload, {
      onConflict: "horse_id,distance_bucket",
    });

  if (upsertError) {
    throw new Error(upsertError.message);
  }
}
function getConditionBucketForStats(condition: string | null | undefined) {
  const value = String(condition || "").toLowerCase();

  if (value.startsWith("good")) return "Good";
  if (value.startsWith("soft")) return "Soft";
  if (value.startsWith("heavy")) return "Heavy";
  if (value.startsWith("synthetic")) return "Synthetic";

  return null;
}

async function updateHorseConditionStat({
  supabase,
  horseId,
  condition,
  finishingPosition,
  now,
}: {
  supabase: any;
  horseId: number;
  condition: string | null | undefined;
  finishingPosition: number;
  now: string;
}) {
  const conditionBucket = getConditionBucketForStats(condition);

  if (!horseId || !conditionBucket || !Number.isFinite(finishingPosition)) {
    return;
  }

  const { data: existing, error: existingError } = await supabase
    .from("horse_condition_stats")
    .select("id, runs, wins, seconds, thirds")
    .eq("horse_id", horseId)
    .eq("condition_bucket", conditionBucket)
    .maybeSingle();

  if (existingError) {
    throw new Error(existingError.message);
  }

  const payload = {
    horse_id: horseId,
    condition_bucket: conditionBucket,
    runs: Number(existing?.runs || 0) + 1,
    wins: Number(existing?.wins || 0) + (finishingPosition === 1 ? 1 : 0),
    seconds: Number(existing?.seconds || 0) + (finishingPosition === 2 ? 1 : 0),
    thirds: Number(existing?.thirds || 0) + (finishingPosition === 3 ? 1 : 0),
    updated_at: now,
  };

  const { error: upsertError } = await supabase
    .from("horse_condition_stats")
    .upsert(payload, {
      onConflict: "horse_id,condition_bucket",
    });

  if (upsertError) {
    throw new Error(upsertError.message);
  }
}
function normaliseText(value: string) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function buildInFilter(values: number[]) {
  return `in.(${values.join(",")})`;
}

async function updateRacePlaceTermsFromActiveField({
  supabase,
  raceId,
}: {
  supabase: any;
  raceId: number;
}) {
  const { data: raceRunners, error: runnersError } = await supabase
    .from("race_runners")
    .select("id, scratched")
    .eq("race_id", raceId);

  if (runnersError) {
    throw new Error(runnersError.message);
  }

  const activeRunnerCount = (raceRunners || []).filter(
    (runner: any) => runner.scratched !== true,
  ).length;

  const placeTerms =
    activeRunnerCount <= 4
      ? "win_only"
      : activeRunnerCount <= 7
        ? "top_2"
        : "top_3";

  const { error: raceUpdateError } = await supabase
    .from("races")
    .update({
      place_terms: placeTerms,
      updated_at: new Date().toISOString(),
    })
    .eq("id", raceId);

  if (raceUpdateError) {
    throw new Error(raceUpdateError.message);
  }

  return {
    activeRunnerCount,
    placeTerms,
  };
}

function getBaseAppUrl() {
  return String(process.env.SMARTPUNT_APP_URL || "")
    .trim()
    .replace(/\/+$/, "");
}

function getHeaderLogoUrl() {
  const appUrl = getBaseAppUrl();
  return appUrl ? `${appUrl}/header-logo.png` : "";
}

function buildEmailHeader({
  eyebrow,
  title,
  subtitle,
}: {
  eyebrow: string;
  title: string;
  subtitle?: string;
}) {
  const logoUrl = getHeaderLogoUrl();

  return `
    <div style="padding: 18px 20px 14px; background: linear-gradient(135deg, #171717, #3f3f46, #ca8a04); color: white;">
      ${
        logoUrl
          ? `
            <div style="margin: 0 0 14px; text-align: center;">
              <img
                src="${logoUrl}"
                alt="SmartPunt"
                style="display: block; width: 100%; max-width: 600px; height: auto; margin: 0 auto;"
              />
            </div>
          `
          : ""
      }
      <div style="font-size: 12px; letter-spacing: 0.28em; text-transform: uppercase; opacity: 0.8;">
        ${eyebrow}
      </div>
      <h1 style="margin: 12px 0 0; font-size: 28px; line-height: 1.2;">
        ${title}
      </h1>
      ${
        subtitle
          ? `<p style="margin: 10px 0 0; opacity: 0.9;">${subtitle}</p>`
          : ""
      }
    </div>
  `;
}

function buildEmailShell({
  headerHtml,
  bodyHtml,
}: {
  headerHtml: string;
  bodyHtml: string;
}) {
  return `
    <div style="font-family: Arial, sans-serif; background: #f8fafc; padding: 24px; color: #111827;">
      <div style="max-width: 640px; margin: 0 auto; background: #ffffff; border-radius: 18px; overflow: hidden; border: 1px solid #e5e7eb;">
        ${headerHtml}
        <div style="padding: 24px;">
          ${bodyHtml}
        </div>
      </div>
    </div>
  `;
}

function buildViewInSmartPuntButton() {
  const appUrl = getBaseAppUrl();

  if (!appUrl) return "";

  return `
    <div style="margin-top: 24px;">
      <a href="${appUrl}" style="display:inline-block;padding:12px 18px;border-radius:12px;background:#111827;color:#fbbf24;text-decoration:none;font-weight:700;">
        View in SmartPunt
      </a>
    </div>
  `;
}

async function getActiveSubscriberEmails() {
  const supabase = await createClient();

  const { data: profiles, error } = await supabase
    .from("profiles")
    .select("email, email_alerts_enabled")
    .eq("role", "user")
    .eq("status", "active")
    .eq("email_alerts_enabled", true);

  if (error) {
    throw new Error(`Failed to load subscriber emails: ${error.message}`);
  }

  return (profiles || [])
    .map((profile: any) => String(profile.email || "").trim())
    .filter(Boolean);
}

async function sendBatchEmails(
  emails: Array<{
    from: string;
    to: string[];
    subject: string;
    html: string;
  }>,
) {
  const resendApiKey = process.env.RESEND_API_KEY;
  if (!resendApiKey || !emails.length) return;

  for (let i = 0; i < emails.length; i += 100) {
    const batch = emails.slice(i, i + 100);

    const response = await fetch("https://api.resend.com/emails/batch", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${resendApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(batch),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to send notification emails: ${errorText}`);
    }
  }
}

async function sendSuggestedTipNotifications({
  race,
  horse,
  type,
  confidence,
  note,
  tipAngle,
  commentary,
}: {
  race: string;
  horse: string;
  type: string;
  confidence: string;
  note: string;
  tipAngle: string;
  commentary: string;
}) {
  const fromEmail = process.env.RESEND_FROM_EMAIL;

  if (!fromEmail) return;

  const recipients = await getActiveSubscriberEmails();
  if (!recipients.length) return;

  const subject = `New SmartPunt Tip: ${race} - ${horse}`;

  const html = (email: string) =>
    buildEmailShell({
      headerHtml: buildEmailHeader({
        eyebrow: "SmartPunt",
        title: "New Tip Just Dropped",
        subtitle: "Premium racing club alert",
      }),
      bodyHtml: `
        <p style="margin: 0; font-size: 14px; color: #6b7280;">${race}</p>
        <h2 style="margin: 6px 0 0; font-size: 28px; color: #111827;">${horse}</h2>

        <div style="margin-top: 16px; display: flex; flex-wrap: wrap; gap: 8px;">
          <span style="display:inline-block;padding:8px 12px;border-radius:999px;background:#ecfccb;color:#166534;font-size:12px;font-weight:700;">${type}</span>
          <span style="display:inline-block;padding:8px 12px;border-radius:999px;background:#e0f2fe;color:#0369a1;font-size:12px;font-weight:700;">${confidence} confidence</span>
                   ${
            note
              ? `<span style="display:inline-block;padding:8px 12px;border-radius:999px;background:#fef3c7;color:#92400e;font-size:12px;font-weight:700;">${note}</span>`
              : ""
          }
          ${
            tipAngle
              ? `<span style="display:inline-block;padding:8px 12px;border-radius:999px;background:#111827;color:#fbbf24;font-size:12px;font-weight:800;text-transform:uppercase;letter-spacing:0.08em;">${tipAngle}</span>`
              : ""
          }
        </div>

        <p style="margin: 20px 0 0; font-size: 15px; line-height: 1.7; color: #374151;">
          ${commentary || `${horse} has been added as a new SmartPunt tip.`}
        </p>

        ${buildViewInSmartPuntButton()}

        <p style="margin-top: 24px; font-size: 12px; color: #9ca3af;">
          Sent to ${email} because you’re an active SmartPunt subscriber.
        </p>
      `,
    });

  const emails = recipients.map((email) => ({
    from: fromEmail,
    to: [email],
    subject,
    html: html(email),
  }));

  await sendBatchEmails(emails);
}
async function sendSmartPuntCalculatorTipNotifications({
  race,
  horse,
  betType,
  score,
  winPercent,
  placePercent,
  raceConfidencePercent,
  raceConfidenceTier,
  raceGap,
}: {
  race: string;
  horse: string;
  betType: string;
  score: number;
  winPercent: number;
  placePercent: number;
  raceConfidencePercent: number;
  raceConfidenceTier: string;
  raceGap: number;
}) {
  const fromEmail = process.env.RESEND_FROM_EMAIL;

  if (!fromEmail) return;

  const recipients = await getActiveSubscriberEmails();
  if (!recipients.length) return;

  const subject = `⚡ SmartPunt Model Signal: ${race} - ${horse}`;

  const html = (email: string) =>
    buildEmailShell({
      headerHtml: `
        <div style="padding: 22px 20px 18px; background: radial-gradient(circle at top left, rgba(251,191,36,0.22), transparent 34%), linear-gradient(135deg, #020617, #111827 48%, #18181b); color: white; border-bottom: 1px solid rgba(251,191,36,0.35);">
          <div style="font-size: 11px; letter-spacing: 0.32em; text-transform: uppercase; color: #fbbf24; font-weight: 800;">
            SmartPunt Calculator
          </div>

          <h1 style="margin: 12px 0 0; font-size: 30px; line-height: 1.15; color: #ffffff;">
            MODEL SIGNAL GENERATED
          </h1>

          <p style="margin: 10px 0 0; font-size: 14px; color: #d4d4d8;">
            Probability-based betting signal · No human commentary attached
          </p>
        </div>
      `,
      bodyHtml: `
        <div style="border-radius: 18px; overflow: hidden; border: 1px solid #111827; background: #020617;">
          <div style="padding: 18px; border-bottom: 1px solid rgba(251,191,36,0.28);">
            <p style="margin: 0; font-size: 12px; color: #fbbf24; letter-spacing: 0.18em; text-transform: uppercase; font-weight: 800;">
              Calculator Output
            </p>

            <p style="margin: 12px 0 0; font-size: 14px; color: #9ca3af;">
              ${race}
            </p>

            <h2 style="margin: 6px 0 0; font-size: 32px; line-height: 1.1; color: #ffffff;">
              ${horse}
            </h2>
          </div>

          <div style="padding: 18px;">
            <div style="display: grid; grid-template-columns: repeat(2, minmax(0,1fr)); gap: 12px;">
              <div style="padding:14px;border-radius:14px;background:#fbbf24;color:#111827;">
                <div style="font-size:10px;opacity:.72;text-transform:uppercase;font-weight:800;letter-spacing:.12em;">Signal</div>
                <div style="margin-top:6px;font-size:22px;font-weight:900;">${betType}</div>
              </div>

              <div style="padding:14px;border-radius:14px;background:#111827;border:1px solid #374151;">
                <div style="font-size:10px;color:#9ca3af;text-transform:uppercase;font-weight:800;letter-spacing:.12em;">Score</div>
                <div style="margin-top:6px;font-size:22px;font-weight:900;color:#ffffff;">${score}</div>
              </div>

              <div style="padding:14px;border-radius:14px;background:#111827;border:1px solid #374151;">
                <div style="font-size:10px;color:#9ca3af;text-transform:uppercase;font-weight:800;letter-spacing:.12em;">Win Chance</div>
                <div style="margin-top:6px;font-size:22px;font-weight:900;color:#ffffff;">${winPercent}%</div>
              </div>

              <div style="padding:14px;border-radius:14px;background:#111827;border:1px solid #374151;">
                <div style="font-size:10px;color:#9ca3af;text-transform:uppercase;font-weight:800;letter-spacing:.12em;">Place Chance</div>
                <div style="margin-top:6px;font-size:22px;font-weight:900;color:#ffffff;">${placePercent}%</div>
              </div>

              <div style="padding:14px;border-radius:14px;background:#111827;border:1px solid #374151;">
                <div style="font-size:10px;color:#9ca3af;text-transform:uppercase;font-weight:800;letter-spacing:.12em;">Race Confidence</div>
                <div style="margin-top:6px;font-size:20px;font-weight:900;color:#ffffff;">
                  ${raceConfidencePercent}% ${raceConfidenceTier ? `· ${raceConfidenceTier}` : ""}
                </div>
              </div>

              <div style="padding:14px;border-radius:14px;background:#111827;border:1px solid #374151;">
                <div style="font-size:10px;color:#9ca3af;text-transform:uppercase;font-weight:800;letter-spacing:.12em;">Score Gap</div>
                <div style="margin-top:6px;font-size:22px;font-weight:900;color:#ffffff;">+${raceGap}</div>
              </div>
            </div>

            <div style="margin-top: 18px; padding: 14px; border-radius: 14px; background: rgba(251,191,36,0.10); border: 1px solid rgba(251,191,36,0.24);">
              <p style="margin: 0; font-size: 13px; line-height: 1.6; color: #fde68a;">
                This is a SmartPunt Calculator signal generated from model scoring. It is separate from Head Tipper selections and will be tracked as its own performance channel.
              </p>
            </div>
          </div>
        </div>

        ${buildViewInSmartPuntButton()}

        <p style="margin-top: 24px; font-size: 12px; color: #9ca3af;">
          Sent to ${email} because you’re an active SmartPunt subscriber.
        </p>
      `,
    });

  const emails = recipients.map((email) => ({
    from: fromEmail,
    to: [email],
    subject,
    html: html(email),
  }));

  await sendBatchEmails(emails);
}
async function sendGetOnEarlyNotifications({
  title,
  horse,
  betType,
  odds,
  commentary,
}: {
  title: string;
  horse: string;
  betType: string;
  odds: string;
  commentary: string;
}) {
  const fromEmail = process.env.RESEND_FROM_EMAIL;

  if (!fromEmail) return;

  const recipients = await getActiveSubscriberEmails();
  if (!recipients.length) return;

  const subject = `Get On Early: ${horse} ${odds ? `(${odds})` : ""}`;

  const html = (email: string) =>
    buildEmailShell({
      headerHtml: buildEmailHeader({
        eyebrow: "SmartPunt",
        title: "Get On Early",
      }),
      bodyHtml: `
        <p style="margin: 0; font-size: 14px; color: #6b7280;">${title}</p>
        <h2 style="margin: 6px 0 0; font-size: 28px; color: #111827;">${horse}</h2>

        <div style="margin-top: 16px; display: flex; flex-wrap: wrap; gap: 8px;">
          <span style="display:inline-block;padding:8px 12px;border-radius:999px;background:#ecfccb;color:#166534;font-size:12px;font-weight:700;">${betType}</span>
          ${
            odds
              ? `<span style="display:inline-block;padding:8px 12px;border-radius:999px;background:#fef3c7;color:#92400e;font-size:12px;font-weight:700;">${odds}</span>`
              : ""
          }
        </div>

        <p style="margin: 20px 0 0; font-size: 15px; line-height: 1.7; color: #374151;">
          ${commentary || `${horse} has been added as an early-value play.`}
        </p>

        ${buildViewInSmartPuntButton()}

        <p style="margin-top: 24px; font-size: 12px; color: #9ca3af;">
          Sent to ${email} because you’re an active SmartPunt subscriber.
        </p>
      `,
    });

  const emails = recipients.map((email) => ({
    from: fromEmail,
    to: [email],
    subject,
    html: html(email),
  }));

  await sendBatchEmails(emails);
}

async function sendPublishedRaceNotification({
  meetingName,
  raceName,
  raceNumber,
  distanceM,
}: {
  meetingName: string;
  raceName: string;
  raceNumber: number;
  distanceM: number | null;
}) {
  const fromEmail = process.env.RESEND_FROM_EMAIL;

  if (!fromEmail) return;

  const recipients = await getActiveSubscriberEmails();
  if (!recipients.length) return;

  const subject = `Published Race: ${meetingName} R${raceNumber}`;
  const raceLabel = `${meetingName} R${raceNumber} ${raceName} ${distanceM ? `- ${distanceM}m` : ""}`;

  const html = (email: string) =>
    buildEmailShell({
      headerHtml: buildEmailHeader({
        eyebrow: "SmartPunt",
        title: "New Published Race",
      }),
      bodyHtml: `
        <h2 style="margin: 6px 0 0; font-size: 28px; color: #111827;">${raceLabel}</h2>

        ${buildViewInSmartPuntButton()}

        <p style="margin-top: 24px; font-size: 12px; color: #9ca3af;">
          Sent to ${email} because you’re an active SmartPunt subscriber.
        </p>
      `,
    });

  const emails = recipients.map((email) => ({
    from: fromEmail,
    to: [email],
    subject,
    html: html(email),
  }));

  await sendBatchEmails(emails);
}
function escapeHtml(value: unknown) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function perthTodayDateString() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Australia/Perth",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function prettyPerthToday() {
  return new Intl.DateTimeFormat("en-AU", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "Australia/Perth",
  }).format(new Date());
}

export async function sendPowerRatingRaceCardEmailAction() {
  try {
    await requireRacingAdmin();

    const fromEmail = process.env.RESEND_FROM_EMAIL;

    if (!fromEmail) {
      return {
        success: false,
        error: "Missing RESEND_FROM_EMAIL.",
      };
    }

    const recipients = await getActiveSubscriberEmails();

    if (!recipients.length) {
      return {
        success: false,
        error: "No active subscribers with email alerts enabled.",
      };
    }

    const supabase = await createClient();
    const today = perthTodayDateString();
    const prettyDate = prettyPerthToday();

    function uniqueNumbers(values: unknown[]) {
      return Array.from(
        new Set(values.map((value) => Number(value)).filter(Boolean)),
      );
    }

    function uniqueStrings(values: unknown[]) {
      return Array.from(
        new Set(
          values
            .map((value) => String(value || "").trim())
            .filter(Boolean),
        ),
      );
    }

    function chunk<T>(items: T[], size = 200) {
      const chunks: T[][] = [];

      for (let index = 0; index < items.length; index += size) {
        chunks.push(items.slice(index, index + size));
      }

      return chunks;
    }

    async function fetchRowsByIds<T>(table: string, ids: number[]) {
      const rows: T[] = [];

      for (const idChunk of chunk(uniqueNumbers(ids))) {
        const { data, error } = await supabase
          .from(table)
          .select("*")
          .in("id", idChunk);

        if (error) {
          throw new Error(error.message);
        }

        rows.push(...((data ?? []) as T[]));
      }

      return rows;
    }

    function tipDisplay(topRunnerId: number, qualifiedTip: any) {
      if (!qualifiedTip || Number(qualifiedTip.runner.id) !== Number(topRunnerId)) {
        return {
          label: "⚪ No Bet",
          tone: "none" as const,
          background: "#27272a",
          border: "#71717a",
          colour: "#e4e4e7",
        };
      }

      if (qualifiedTip.type === "Win") {
        return {
          label: "🏆 Win Tip",
          tone: "win" as const,
          background: "#064e3b",
          border: "#34d399",
          colour: "#d1fae5",
        };
      }

      if (qualifiedTip.type === "Place") {
        return {
          label: "🥈 Place Tip",
          tone: "place" as const,
          background: "#075985",
          border: "#38bdf8",
          colour: "#e0f2fe",
        };
      }

      return {
        label: "⚪ No Bet",
        tone: "none" as const,
        background: "#27272a",
        border: "#71717a",
        colour: "#e4e4e7",
      };
    }

    const meetings = await fetchAllRows<any>({
      getPage: async (from, to) => {
        const result = await supabase
          .from("meetings")
          .select("*")
          .eq("meeting_date", today)
          .order("meeting_name", { ascending: true })
          .range(from, to);

        return {
          data: result.data ?? [],
          error: result.error,
        };
      },
    });

    const meetingIds = meetings.map((meeting) => Number(meeting.id));

    const currentRaces = meetingIds.length
      ? await fetchAllRows<any>({
          getPage: async (from, to) => {
            const result = await supabase
              .from("races")
              .select("*")
              .in("meeting_id", meetingIds)
              .neq("status", "closed")
              .order("meeting_id", { ascending: true })
              .order("race_number", { ascending: true })
              .range(from, to);

            return {
              data: result.data ?? [],
              error: result.error,
            };
          },
        })
      : [];

    const currentRaceIds = uniqueNumbers(currentRaces.map((race) => race.id));

    const currentRunners = currentRaceIds.length
      ? await fetchAllRows<any>({
          getPage: async (from, to) => {
            const result = await supabase
              .from("race_runners")
              .select("*")
              .in("race_id", currentRaceIds)
              .eq("scratched", false)
              .is("finishing_position", null)
              .order("race_id", { ascending: true })
              .order("barrier", { ascending: true })
              .range(from, to);

            return {
              data: result.data ?? [],
              error: result.error,
            };
          },
        })
      : [];

    const activeHorseIds = uniqueNumbers(
      currentRunners.map((runner) => runner.horse_id),
    );

    const horses = await fetchRowsByIds<Horse>("horses", activeHorseIds);

    let historicalRunners: Runner[] = [];

    if (activeHorseIds.length) {
      for (const horseIdChunk of chunk(activeHorseIds)) {
        const { data, error } = await supabase
          .from("race_runners")
          .select("*")
          .in("horse_id", horseIdChunk)
          .not("finishing_position", "is", null);

        if (error) {
          throw new Error(error.message);
        }

        historicalRunners.push(...((data ?? []) as Runner[]));
      }
    }

    const runnerMap = new Map<number, Runner>();

    [...historicalRunners, ...currentRunners].forEach((runner) => {
      runnerMap.set(Number(runner.id), runner as Runner);
    });

    const runners = Array.from(runnerMap.values());

    const requiredRaceIds = uniqueNumbers([
      ...currentRaceIds,
      ...historicalRunners.map((runner) => runner.race_id),
    ]);

    const historicalAndCurrentRaces = await fetchRowsByIds<Race>(
      "races",
      requiredRaceIds,
    );

    const raceMap = new Map<number, Race>();

    [...historicalAndCurrentRaces, ...currentRaces].forEach((race) => {
      raceMap.set(Number(race.id), race as Race);
    });

    const races = Array.from(raceMap.values());

    const requiredMeetingIds = uniqueNumbers([
      ...meetingIds,
      ...races.map((race) => race.meeting_id),
    ]);

    const historicalAndCurrentMeetings = await fetchRowsByIds<Meeting>(
      "meetings",
      requiredMeetingIds,
    );

    const meetingMap = new Map<number, Meeting>();

    [...historicalAndCurrentMeetings, ...meetings].forEach((meeting) => {
      meetingMap.set(Number(meeting.id), meeting as Meeting);
    });

    const allMeetings = Array.from(meetingMap.values());

    const activeJockeyNames = uniqueStrings(
      currentRunners.map((runner) => runner.jockey_name),
    );

    let jockeyProfiles: any[] = [];

    if (activeJockeyNames.length) {
      for (const nameChunk of chunk(activeJockeyNames)) {
        const { data, error } = await supabase
          .from("jockey_profiles")
          .select("*")
          .in("jockey_name", nameChunk);

        if (error) {
          throw new Error(error.message);
        }

        jockeyProfiles.push(...((data ?? []) as any[]));
      }
    }

    const selections = currentRaces
      .map((race) => {
        const meeting = meetingMap.get(Number(race.meeting_id)) || null;

        const scoredRunners = calculateRaceScores({
          activeRace: race as Race,
          races,
          runners,
          horses,
          meetings: allMeetings,
          jockeyProfiles,
        });

        const topRunner = scoredRunners[0] || null;

        if (!topRunner) return null;

        const raceConfidence = calculateRaceConfidence(scoredRunners, {
trackCondition: race.track_condition || meeting?.track_condition || null,
          raceName: race.race_name,
          placeTerms: (race as any).place_terms || "top_3",
        });

const qualifiedTip = getQualifiedCalculatorTip(scoredRunners, {
trackCondition: race.track_condition || meeting?.track_condition || null,
  raceName: race.race_name,
  placeTerms: (race as any).place_terms || "top_3",
  meetingDate: meeting?.meeting_date || null,
});

        const tip = tipDisplay(Number(topRunner.id), qualifiedTip);

        return {
          meetingName: meeting?.meeting_name || "Unknown meeting",
          trackCondition:
            race.track_condition ||
            meeting?.track_condition ||
            "",
          raceNumber: Number(race.race_number),
          raceName: race.race_name || "",
          distance: race.distance_m || null,
          horseName: topRunner.horse_name || "",
          score: Number(topRunner.score),
          winPercent: Number(topRunner.winPercent),
          placePercent: Number(topRunner.placePercent),
          confidenceTier: raceConfidence.tier,
          confidencePercent: raceConfidence.confidencePercent,
          tipLabel: tip.label,
          tipBackground: tip.background,
          tipBorder: tip.border,
          tipColour: tip.colour,
        };
      })
      .filter(Boolean) as Array<{
        meetingName: string;
        trackCondition: string;
        raceNumber: number;
        raceName: string;
        distance: number | null;
        horseName: string;
        score: number;
        winPercent: number;
        placePercent: number;
        confidenceTier: string;
        confidencePercent: number;
        tipLabel: string;
        tipBackground: string;
        tipBorder: string;
        tipColour: string;
      }>;

    if (!selections.length) {
      return {
        success: false,
        error: "No Calculator Race Card selections found for today's active races.",
      };
    }

    const grouped = new Map<string, typeof selections>();

    selections.forEach((selection) => {
      const existing = grouped.get(selection.meetingName) || [];
      existing.push(selection);
      grouped.set(selection.meetingName, existing);
    });

    const meetingBlocks = Array.from(grouped.entries())
      .map(([meetingName, meetingSelections]) => {
        const rows = meetingSelections
          .sort((a, b) => a.raceNumber - b.raceNumber)
          .map(
            (selection) => `
              <tr>
                <td style="padding:12px 8px;border-bottom:1px solid #27272a;color:#fbbf24;font-weight:900;">R${selection.raceNumber}</td>
                <td style="padding:12px 8px;border-bottom:1px solid #27272a;color:#ffffff;font-weight:900;">
                  ${escapeHtml(selection.horseName)}
                  <div style="margin-top:3px;color:#a1a1aa;font-size:11px;font-weight:700;">
                    ${escapeHtml(selection.confidenceTier)} · Score ${Math.round(selection.score)}
                  </div>
                </td>
                <td style="padding:12px 8px;border-bottom:1px solid #27272a;text-align:right;">
                  <span style="display:inline-block;border:1px solid ${selection.tipBorder};background:${selection.tipBackground};color:${selection.tipColour};border-radius:999px;padding:6px 9px;font-size:11px;font-weight:900;text-transform:uppercase;letter-spacing:0.06em;white-space:nowrap;">
                    ${escapeHtml(selection.tipLabel)}
                  </span>
                </td>
              </tr>
            `,
          )
          .join("");

        return `
          <div style="margin-top:18px;border:1px solid #fbbf24;border-radius:16px;overflow:hidden;background:#09090b;">
            <div style="padding:14px 16px;background:#020617;border-bottom:1px solid #fbbf24;">
              <div style="font-size:17px;font-weight:900;color:#fbbf24;text-transform:uppercase;letter-spacing:0.08em;">
                🐎 ${escapeHtml(meetingName)}
              </div>
              <div style="margin-top:4px;font-size:12px;color:#d1d5db;">
                ${escapeHtml(meetingSelections[0]?.trackCondition || "")}
              </div>
            </div>

            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;background:#09090b;">
              <thead>
                <tr style="background:#18181b;">
                  <th align="left" style="padding:9px 8px;color:#fbbf24;font-size:11px;text-transform:uppercase;letter-spacing:0.1em;">Race</th>
                  <th align="left" style="padding:9px 8px;color:#fbbf24;font-size:11px;text-transform:uppercase;letter-spacing:0.1em;">Selection</th>
                  <th align="right" style="padding:9px 8px;color:#fbbf24;font-size:11px;text-transform:uppercase;letter-spacing:0.1em;">Tip</th>
                </tr>
              </thead>
              <tbody>${rows}</tbody>
            </table>
          </div>
        `;
      })
      .join("");

    const topRated = [...selections]
      .sort((a, b) => Number(b.score || 0) - Number(a.score || 0))
      .slice(0, 8);

    const topRatedRows = topRated
      .map(
        (selection, index) => `
          <tr>
            <td style="padding:10px 8px;border-bottom:1px solid #27272a;color:#fbbf24;font-weight:900;">${index + 1}</td>
            <td style="padding:10px 8px;border-bottom:1px solid #27272a;color:#ffffff;font-weight:900;">
              ${escapeHtml(selection.horseName)}
            </td>
            <td style="padding:10px 8px;border-bottom:1px solid #27272a;color:#d4d4d8;">
              ${escapeHtml(selection.meetingName)} R${selection.raceNumber}
            </td>
            <td style="padding:10px 8px;border-bottom:1px solid #27272a;text-align:right;">
              <span style="display:inline-block;border:1px solid ${selection.tipBorder};background:${selection.tipBackground};color:${selection.tipColour};border-radius:999px;padding:6px 9px;font-size:11px;font-weight:900;text-transform:uppercase;letter-spacing:0.06em;white-space:nowrap;">
                ${escapeHtml(selection.tipLabel)}
              </span>
            </td>
          </tr>
        `,
      )
      .join("");

    const appUrl = getBaseAppUrl();
    const raceCardUrl = appUrl ? `${appUrl}/admin/power-rating-race-card` : "";

    const subject = `SmartPunt Calculator Race Card - ${prettyDate}`;

    const html = (email: string) =>
      buildEmailShell({
        headerHtml: `
          <div style="padding:24px 22px;background:#020617;color:#ffffff;border-bottom:4px solid #fbbf24;">
            <div style="font-size:11px;letter-spacing:0.28em;text-transform:uppercase;color:#fbbf24;font-weight:900;">
              SmartPunt Calculator Race Card
            </div>
            <h1 style="margin:12px 0 0;font-size:28px;line-height:1.15;color:#ffffff;">
              ${escapeHtml(prettyDate)} Race Card
            </h1>
            <p style="margin:10px 0 0;font-size:14px;color:#d1d5db;">
              Calculator #1 selection in every active race, with Win / Place / No Bet status.
            </p>
          </div>
        `,
        bodyHtml: `
          <div style="padding:14px 16px;border-radius:14px;background:#fffbeb;border:1px solid #fde68a;color:#78350f;font-size:13px;line-height:1.6;font-weight:700;">
            These selections are generated from the SmartPunt Calculator. They are separate from Head Tipper selections and should be used with discipline.
          </div>

          ${meetingBlocks}

          <div style="margin-top:22px;border:1px solid #fbbf24;border-radius:16px;overflow:hidden;background:#09090b;">
            <div style="padding:14px 16px;background:#020617;color:#fbbf24;font-size:16px;font-weight:900;text-transform:uppercase;letter-spacing:0.1em;border-bottom:1px solid #fbbf24;">
              Top Calculator Selections
            </div>

            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;background:#09090b;">
              <tbody>${topRatedRows}</tbody>
            </table>
          </div>

          ${
            raceCardUrl
              ? `
                <div style="margin-top:22px;">
                  <a href="${raceCardUrl}" style="display:inline-block;padding:12px 18px;border-radius:12px;background:#fbbf24;color:#111827;text-decoration:none;font-weight:900;">
                    View Calculator Race Card
                  </a>
                </div>
              `
              : ""
          }

          <p style="margin-top:24px;font-size:12px;color:#6b7280;">
            Sent to ${escapeHtml(email)} because you’re an active SmartPunt subscriber with email alerts enabled.
          </p>
        `,
      });

    const emails = recipients.map((email) => ({
      from: fromEmail,
      to: [email],
      subject,
      html: html(email),
    }));

    await sendBatchEmails(emails);

    revalidatePath("/admin/power-rating-race-card");

    return {
      success: true,
      error: null,
      sent: recipients.length,
    };
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error
          ? error.message
          : "Failed to send Calculator Race Card email.",
    };
  }
}
async function getRaceDeletionBlockReason(
  raceIds: number[],
): Promise<string | null> {
  const safeRaceIds = Array.from(
    new Set(
      raceIds
        .map(Number)
        .filter(Boolean),
    ),
  );

  if (!safeRaceIds.length) {
    return null;
  }

  const raceFilter =
    buildInFilter(safeRaceIds);

  const [
    maverickTips,
    calculatorTips,
    subscriberBets,
    calculatorPredictions,
    powerPredictions,
    researchPredictions,
    componentSnapshots,
    resultedRunners,
  ] = await Promise.all([
    serviceRoleSelect(
      `suggested_tips?select=id&race_id=${raceFilter}&limit=1`,
    ),

    serviceRoleSelect(
      `smartpunt_calculator_tips?select=id&race_id=${raceFilter}&limit=1`,
    ),

    serviceRoleSelect(
      `user_bets?select=id&race_id=${raceFilter}&limit=1`,
    ),

    serviceRoleSelect(
      `calculator_predictions?select=id&race_id=${raceFilter}&limit=1`,
    ),

    serviceRoleSelect(
      `power_rating_predictions?select=id&race_id=${raceFilter}&limit=1`,
    ),

    serviceRoleSelect(
      `race_prediction_snapshot_runners?select=id&race_id=${raceFilter}&limit=1`,
    ),

    serviceRoleSelect(
      `runner_component_snapshots?select=id&race_id=${raceFilter}&limit=1`,
    ),

    serviceRoleSelect(
      `race_runners?select=id&race_id=${raceFilter}&finishing_position=not.is.null&limit=1`,
    ),
  ]);

  const blockers: string[] = [];

  if (
    Array.isArray(maverickTips) &&
    maverickTips.length > 0
  ) {
    blockers.push("published Maverick tips");
  }

  if (
    Array.isArray(calculatorTips) &&
    calculatorTips.length > 0
  ) {
    blockers.push("Calculator tips");
  }

  if (
    Array.isArray(subscriberBets) &&
    subscriberBets.length > 0
  ) {
    blockers.push("subscriber bets");
  }

  if (
    Array.isArray(resultedRunners) &&
    resultedRunners.length > 0
  ) {
    blockers.push("saved race results");
  }

  if (
    (Array.isArray(calculatorPredictions) &&
      calculatorPredictions.length > 0) ||
    (Array.isArray(powerPredictions) &&
      powerPredictions.length > 0) ||
    (Array.isArray(researchPredictions) &&
      researchPredictions.length > 0) ||
    (Array.isArray(componentSnapshots) &&
      componentSnapshots.length > 0)
  ) {
    blockers.push("Calculator or research snapshots");
  }

  if (!blockers.length) {
    return null;
  }

  return (
    "This race cannot be deleted because it contains " +
    blockers.join(", ") +
    ". Abandon or archive it instead so SmartPunt's history remains intact."
  );
}

async function getRunnerDeletionBlockReason(
  runnerIds: number[],
): Promise<string | null> {
  const safeRunnerIds = Array.from(
    new Set(
      runnerIds
        .map(Number)
        .filter(Boolean),
    ),
  );

  if (!safeRunnerIds.length) {
    return null;
  }

  const runnerFilter =
    buildInFilter(safeRunnerIds);

  const [
    maverickTips,
    calculatorTips,
    subscriberBets,
    calculatorPredictions,
    powerPredictions,
    researchPredictions,
    componentSnapshots,
    resultedRunners,
  ] = await Promise.all([
    serviceRoleSelect(
      `suggested_tips?select=id&race_runner_id=${runnerFilter}&limit=1`,
    ),

    serviceRoleSelect(
      `smartpunt_calculator_tips?select=id&race_runner_id=${runnerFilter}&limit=1`,
    ),

    serviceRoleSelect(
      `user_bets?select=id&race_runner_id=${runnerFilter}&limit=1`,
    ),

    serviceRoleSelect(
      `calculator_predictions?select=id&runner_id=${runnerFilter}&limit=1`,
    ),

    serviceRoleSelect(
      `power_rating_predictions?select=id&runner_id=${runnerFilter}&limit=1`,
    ),

    serviceRoleSelect(
      `race_prediction_snapshot_runners?select=id&runner_id=${runnerFilter}&limit=1`,
    ),

    serviceRoleSelect(
      `runner_component_snapshots?select=id&runner_id=${runnerFilter}&limit=1`,
    ),

    serviceRoleSelect(
      `race_runners?select=id&id=${runnerFilter}&finishing_position=not.is.null&limit=1`,
    ),
  ]);

  const blockers: string[] = [];

  if (
    Array.isArray(maverickTips) &&
    maverickTips.length > 0
  ) {
    blockers.push("a Maverick tip");
  }

  if (
    Array.isArray(calculatorTips) &&
    calculatorTips.length > 0
  ) {
    blockers.push("a Calculator tip");
  }

  if (
    Array.isArray(subscriberBets) &&
    subscriberBets.length > 0
  ) {
    blockers.push("subscriber bets");
  }

  if (
    Array.isArray(resultedRunners) &&
    resultedRunners.length > 0
  ) {
    blockers.push("a saved result");
  }

  if (
    (Array.isArray(calculatorPredictions) &&
      calculatorPredictions.length > 0) ||
    (Array.isArray(powerPredictions) &&
      powerPredictions.length > 0) ||
    (Array.isArray(researchPredictions) &&
      researchPredictions.length > 0) ||
    (Array.isArray(componentSnapshots) &&
      componentSnapshots.length > 0)
  ) {
    blockers.push("Calculator or research history");
  }

  if (!blockers.length) {
    return null;
  }

  return (
    "This runner cannot be deleted because it is linked to " +
    blockers.join(", ") +
    ". Edit or scratch the runner instead."
  );
}
// SmartPunt horse master form seed active

const SMARTPUNT_CLASSIFIER_VERSION = "race-classifier-v1";

function getResearchDistanceBand(
  distance: number | null | undefined,
): string | null {
  const value = Number(distance);

  if (!Number.isFinite(value) || value <= 0) {
    return null;
  }

  if (value >= 1000 && value <= 1100) return "1000-1100";
  if (value === 1200) return "1200";
  if (value >= 1300 && value <= 1400) return "1300-1400";
  if (value >= 1500 && value <= 1600) return "1500-1600";
  if (value >= 1700 && value <= 2000) return "1700-2000";

  if (value > 2000) return "2001+";

  return "Other";
}

function getResearchConditionBand(
  condition: string | null | undefined,
): string {
  const value = String(condition || "")
    .trim()
    .toLowerCase();

  if (value.startsWith("good")) return "Good";
  if (value.startsWith("soft")) return "Soft";
  if (value.startsWith("heavy")) return "Heavy";
  if (value.startsWith("synthetic")) return "Synthetic";

  return "Unknown";
}

function getResearchFieldSizeBand(
  activeRunnerCount: number,
): string {
  if (activeRunnerCount <= 6) return "1-6";
  if (activeRunnerCount <= 9) return "7-9";
  if (activeRunnerCount <= 12) return "10-12";
  if (activeRunnerCount <= 15) return "13-15";

  return "16+";
}

async function saveRaceClassificationSnapshot({
  race,
  meeting,
  activeRunnerCount,
  raceConfidence,
  snapshotAt,
  snapshotBatchId,
}: {
  race: Race;
  meeting: Meeting | null;
  activeRunnerCount: number;
  raceConfidence: {
    tier: string;
    confidencePercent: number;
    gap: number;
  };
  snapshotAt: string;
  snapshotBatchId: string;
}) {
  const payload = {
    race_id: Number(race.id),
    meeting_id: race.meeting_id
      ? Number(race.meeting_id)
      : null,

    scoring_version: SMARTPUNT_SCORING_VERSION,
    classifier_version: SMARTPUNT_CLASSIFIER_VERSION,

    meeting_name: meeting?.meeting_name || null,
    meeting_date: meeting?.meeting_date || null,

    race_number: Number(race.race_number),
    race_name: race.race_name || null,
    distance_m: race.distance_m || null,

    distance_band: getResearchDistanceBand(
      race.distance_m,
    ),

    track_condition:
      race.track_condition ||
      meeting?.track_condition ||
      null,

    condition_band: getResearchConditionBand(
      race.track_condition ||
      meeting?.track_condition,
    ),

    place_terms:
      (race as any)?.place_terms || "top_3",

    active_runner_count: activeRunnerCount,
    field_size_band:
      getResearchFieldSizeBand(activeRunnerCount),

    race_confidence_tier:
      raceConfidence.tier,

    race_confidence_percent:
      Number(raceConfidence.confidencePercent),

    race_gap: Number(raceConfidence.gap || 0),

    meeting_type: null,
    race_class: null,
    complexity_band: null,

    snapshot_batch_id: snapshotBatchId,
    snapshot_stage: "pre_settlement",
    snapshot_at: snapshotAt,
  };

  await serviceRoleFetch(
    "race_classification_snapshots?on_conflict=race_id,scoring_version,classifier_version,snapshot_stage",
    {
      method: "POST",
      headers: {
        Prefer:
          "resolution=ignore-duplicates,return=minimal",
      },
      body: JSON.stringify(payload),
    },
  );
}
async function savePredictionSnapshotRunners({
  race,
  meeting,
  scoredRunners,
  raceConfidence,
  qualifiedTip,
  snapshotAt,
  snapshotBatchId,
}: {
  race: Race;
  meeting: Meeting | null;
  scoredRunners: ReturnType<typeof calculateRaceScores>;
  raceConfidence: {
    tier: string;
    confidencePercent: number;
    gap: number;
    suggestedBet?: string | null;
  };
  qualifiedTip: ReturnType<typeof getQualifiedCalculatorTip>;
  snapshotAt: string;
  snapshotBatchId: string;
}) {
  const payload = scoredRunners.map((runner) => {
    const snapshotRunner = runner as typeof runner & {
      runner_number?: number | null;
      barrier?: number | null;
      effectiveBarrier?: number | null;
      jockey_name?: string | null;
      trainer_name?: string | null;
      weight_kg?: number | null;
      apprentice_claim_kg?: number | null;
      effectiveWeight?: number | null;
      scratched?: boolean | null;

      form_last_6?: string | null;
      track_form_last_6?: string | null;
      distance_form_last_6?: string | null;

      import_good_record?: string | null;
      import_soft_record?: string | null;
      import_heavy_record?: string | null;
      import_synthetic_record?: string | null;

      horse_form_last_6?: string | null;
      horse_track_form_last_6?: string | null;
      horse_distance_form_last_6?: string | null;

      good_track_record?: string | null;
      soft_track_record?: string | null;
      heavy_track_record?: string | null;
      synthetic_track_record?: string | null;

      smartpunt_power_rating?: number | null;
      verdict?: string | null;
    };

    const isQualifiedTip =
      qualifiedTip !== null &&
      qualifiedTip !== undefined &&
      Number(qualifiedTip.runner.id) === Number(runner.id);

    const smartPuntTipType = isQualifiedTip
      ? qualifiedTip.type
      : "No Bet";

    const raceGap = isQualifiedTip
      ? Number(
          qualifiedTip.gap ||
            raceConfidence.gap ||
            0,
        )
      : Number(raceConfidence.gap || 0);

    const runnerNumber =
      snapshotRunner.runner_number !== null &&
      snapshotRunner.runner_number !== undefined
        ? Number(snapshotRunner.runner_number)
        : null;

    const barrier =
      snapshotRunner.barrier !== null &&
      snapshotRunner.barrier !== undefined
        ? Number(snapshotRunner.barrier)
        : null;

    const effectiveBarrier =
      snapshotRunner.effectiveBarrier !== null &&
      snapshotRunner.effectiveBarrier !== undefined
        ? Number(snapshotRunner.effectiveBarrier)
        : null;

    const weightKg =
      snapshotRunner.weight_kg !== null &&
      snapshotRunner.weight_kg !== undefined
        ? Number(snapshotRunner.weight_kg)
        : null;

    const apprenticeClaimKg =
      snapshotRunner.apprentice_claim_kg !== null &&
      snapshotRunner.apprentice_claim_kg !== undefined
        ? Number(snapshotRunner.apprentice_claim_kg)
        : null;

    const effectiveWeightKg =
      snapshotRunner.effectiveWeight !== null &&
      snapshotRunner.effectiveWeight !== undefined
        ? Number(snapshotRunner.effectiveWeight)
        : weightKg !== null
          ? Math.max(
              0,
              weightKg - Number(apprenticeClaimKg || 0),
            )
          : null;

    return {
      race_id: Number(race.id),

      meeting_id: race.meeting_id
        ? Number(race.meeting_id)
        : null,

      runner_id: Number(runner.id),

      horse_id: runner.horse_id
        ? Number(runner.horse_id)
        : null,

      meeting_name:
        meeting?.meeting_name || null,

      meeting_date:
        meeting?.meeting_date || null,

      race_number:
        Number(race.race_number),

      race_name:
        race.race_name || null,

      distance_m:
        race.distance_m !== null &&
        race.distance_m !== undefined
          ? Number(race.distance_m)
          : null,

      track_condition:
        race.track_condition ||
        meeting?.track_condition ||
        null,

      place_terms:
        (race as any)?.place_terms || "top_3",

      horse_name:
        snapshotRunner.horse_name || null,

      runner_number:
        runnerNumber,

      barrier,

      effective_barrier:
        effectiveBarrier,

      jockey_name:
        snapshotRunner.jockey_name || null,

      trainer_name:
        snapshotRunner.trainer_name || null,

      weight_kg:
        weightKg,

      apprentice_claim_kg:
        apprenticeClaimKg,

      effective_weight_kg:
        effectiveWeightKg,

      scratched:
        snapshotRunner.scratched === true,

      runner_form_last_6:
        snapshotRunner.form_last_6 || null,

      runner_track_form_last_6:
        snapshotRunner.track_form_last_6 || null,

      runner_distance_form_last_6:
        snapshotRunner.distance_form_last_6 || null,

      /*
       * The scored runner currently exposes the runner-level imported
       * form fields. Separate horse-master fields are not guaranteed to
       * be present in this function, so they remain null unless the
       * scoring result explicitly supplies them.
       */
      horse_form_last_6:
        snapshotRunner.horse_form_last_6 || null,

      horse_track_form_last_6:
        snapshotRunner.horse_track_form_last_6 || null,

      horse_distance_form_last_6:
        snapshotRunner.horse_distance_form_last_6 || null,

      good_track_record:
        snapshotRunner.import_good_record ||
        snapshotRunner.good_track_record ||
        null,

      soft_track_record:
        snapshotRunner.import_soft_record ||
        snapshotRunner.soft_track_record ||
        null,

      heavy_track_record:
        snapshotRunner.import_heavy_record ||
        snapshotRunner.heavy_track_record ||
        null,

      synthetic_track_record:
        snapshotRunner.import_synthetic_record ||
        snapshotRunner.synthetic_track_record ||
        null,

      predicted_rank:
        Number(runner.rank),

      score:
        Number(runner.score),

      win_percent:
        Number(runner.winPercent),

      place_percent:
        Number(runner.placePercent),

      race_gap:
        raceGap,

      smartpunt_tip:
        isQualifiedTip,

      smartpunt_tip_type:
        smartPuntTipType,

      suggested_bet:
        raceConfidence.suggestedBet || null,

      verdict:
        snapshotRunner.verdict ||
        (isQualifiedTip
          ? `${smartPuntTipType} Tip`
          : "No Bet"),

      smartpunt_power_rating:
        snapshotRunner.smartpunt_power_rating !== null &&
        snapshotRunner.smartpunt_power_rating !== undefined
          ? Number(snapshotRunner.smartpunt_power_rating)
          : null,

      race_confidence_tier:
        raceConfidence.tier,

      race_confidence_percent:
        Number(raceConfidence.confidencePercent),

      scoring_version:
        SMARTPUNT_SCORING_VERSION,

      classifier_version:
        SMARTPUNT_CLASSIFIER_VERSION,

      snapshot_batch_id:
        snapshotBatchId,

      snapshot_stage:
        "pre_settlement",

      snapshot_at:
        snapshotAt,
    };
  });

  if (!payload.length) {
    return;
  }

  await serviceRoleFetch(
    "race_prediction_snapshot_runners?on_conflict=race_id,runner_id,scoring_version,classifier_version,snapshot_stage",
    {
      method: "POST",
      headers: {
        Prefer:
          "resolution=ignore-duplicates,return=minimal",
      },
      body: JSON.stringify(payload),
    },
  );
}
async function saveRunnerComponentSnapshots({
  race,
  scoredRunners,
  snapshotAt,
  snapshotBatchId,
}: {
  race: Race;
  scoredRunners: ReturnType<typeof calculateRaceScores>;
  snapshotAt: string;
  snapshotBatchId: string;
}) {
  const payload = scoredRunners.map((runner) => ({
    race_id: Number(race.id),

    meeting_id:
      race.meeting_id !== null &&
      race.meeting_id !== undefined
        ? Number(race.meeting_id)
        : null,

    runner_id: Number(runner.id),

    horse_id:
      runner.horse_id !== null &&
      runner.horse_id !== undefined
        ? Number(runner.horse_id)
        : null,

    snapshot_batch_id: snapshotBatchId,

    scoring_version: SMARTPUNT_SCORING_VERSION,
    classifier_version: SMARTPUNT_CLASSIFIER_VERSION,

    predicted_rank: Number(runner.rank),
    total_score: Number(runner.score),

    power_rating:
      runner.components.powerRating !== null &&
      runner.components.powerRating !== undefined
        ? Number(runner.components.powerRating)
        : null,

    power_adjustment: Number(
      runner.components.powerAdjustment || 0,
    ),

    base_score: Number(
      runner.audit.overall.baseScore,
    ),

    standout_bonus: Number(
      runner.audit.overall.standoutBonus || 0,
    ),

    overconfidence_dampener_applied:
      runner.audit.overall
        .overconfidenceDampenerApplied === true,

    component_scores: runner.components,
    scoring_audit: runner.audit,

    snapshot_stage: "pre_settlement",
    snapshot_at: snapshotAt,
  }));

  if (!payload.length) {
    return;
  }

  await serviceRoleFetch(
    "runner_component_snapshots?on_conflict=race_id,runner_id,scoring_version,classifier_version,snapshot_stage",
    {
      method: "POST",
      headers: {
        Prefer:
          "resolution=ignore-duplicates,return=minimal",
      },
      body: JSON.stringify(payload),
    },
  );
}
async function saveResearchSnapshots({
  race,
  meeting,
  activeRunnerCount,
  scoredRunners,
  raceConfidence,
  qualifiedTip,
  snapshotAt,
  snapshotBatchId,
}: {
  race: Race;
  meeting: Meeting | null;
  activeRunnerCount: number;
  scoredRunners: ReturnType<typeof calculateRaceScores>;
  raceConfidence: {
    tier: string;
    confidencePercent: number;
    gap: number;
  };
  qualifiedTip: ReturnType<typeof getQualifiedCalculatorTip>;
  snapshotAt: string;
  snapshotBatchId: string;
}) {
  try {
    await saveRaceClassificationSnapshot({
      race,
      meeting,
      activeRunnerCount,
      raceConfidence,
      snapshotAt,
      snapshotBatchId,
    });
  } catch (classificationSnapshotError) {
    console.error(
      "Race classification snapshot failed:",
      {
        raceId: Number(race.id),
        snapshotBatchId,
        scoringVersion:
          SMARTPUNT_SCORING_VERSION,
        classifierVersion:
          SMARTPUNT_CLASSIFIER_VERSION,
        error: classificationSnapshotError,
      },
    );
  }

  try {
    await savePredictionSnapshotRunners({
      race,
      meeting,
      scoredRunners,
      raceConfidence,
      qualifiedTip,
      snapshotAt,
      snapshotBatchId,
    });
  } catch (predictionSnapshotError) {
    console.error(
      "Race prediction runner snapshot failed:",
      {
        raceId: Number(race.id),
        snapshotBatchId,
        scoringVersion:
          SMARTPUNT_SCORING_VERSION,
        classifierVersion:
          SMARTPUNT_CLASSIFIER_VERSION,
        error: predictionSnapshotError,
      },
    );
  }

  try {
    await saveRunnerComponentSnapshots({
      race,
      scoredRunners,
      snapshotAt,
      snapshotBatchId,
    });
  } catch (componentSnapshotError) {
    console.error(
      "Runner component snapshot failed:",
      {
        raceId: Number(race.id),
        snapshotBatchId,
        scoringVersion:
          SMARTPUNT_SCORING_VERSION,
        classifierVersion:
          SMARTPUNT_CLASSIFIER_VERSION,
        error: componentSnapshotError,
      },
    );
  }
}
type CalculatorTipEvolutionState = {
  tip: string;
  runnerId: number | null;
  horseId: number | null;
  score: number | null;
  winPercent: number | null;
  placePercent: number | null;
  gap: number | null;
  confidencePercent: number | null;
  confidenceTier: string | null;
  scoringVersion: string;
};

type CalculatorTipEvolutionReason = {
  code: string;
  label: string;
  previousValue?: string | number | null;
  newValue?: string | number | null;
};

function normaliseEvolutionNumber(
  value: string | number | null | undefined,
): number | null {
  if (
    value === null ||
    value === undefined ||
    value === ""
  ) {
    return null;
  }

  const numberValue = Number(value);

  if (!Number.isFinite(numberValue)) {
    return null;
  }

  return Number(numberValue.toFixed(4));
}

function buildCalculatorTipEvolutionState({
  scoredRunners,
  raceConfidence,
  qualifiedTip,
}: {
  scoredRunners: ReturnType<typeof calculateRaceScores>;
  raceConfidence: {
    tier: string;
    confidencePercent: number;
    gap: number;
  };
  qualifiedTip: ReturnType<typeof getQualifiedCalculatorTip>;
}): CalculatorTipEvolutionState {
const selectedRunner =
  qualifiedTip?.runner || scoredRunners[0] || null;

const selectedScoredRunner = selectedRunner
  ? scoredRunners.find(
      (runner) =>
        Number(runner.id) === Number(selectedRunner.id),
    ) || null
  : null;

const tip =
  qualifiedTip &&
  selectedRunner &&
  Number(qualifiedTip.runner.id) === Number(selectedRunner.id)
    ? String(qualifiedTip.type || "No Bet")
    : "No Bet";

  return {
    tip,

    runnerId: selectedRunner?.id
      ? Number(selectedRunner.id)
      : null,

horseId: selectedScoredRunner?.horse_id
  ? Number(selectedScoredRunner.horse_id)
  : null,

    score: normaliseEvolutionNumber(
      selectedRunner?.score,
    ),

    winPercent: normaliseEvolutionNumber(
      selectedRunner?.winPercent,
    ),

    placePercent: normaliseEvolutionNumber(
      selectedRunner?.placePercent,
    ),

    gap: normaliseEvolutionNumber(
      qualifiedTip?.gap ?? raceConfidence.gap,
    ),

    confidencePercent: normaliseEvolutionNumber(
      raceConfidence.confidencePercent,
    ),

    confidenceTier:
      String(raceConfidence.tier || "").trim() || null,

    scoringVersion: SMARTPUNT_SCORING_VERSION,
  };
}

function buildCalculatorTipEvolutionReasons(
  previousState: CalculatorTipEvolutionState | null,
  newState: CalculatorTipEvolutionState,
): CalculatorTipEvolutionReason[] {
  if (!previousState) {
    return [
      {
        code: "initial_state",
        label: "Initial calculator state recorded",
        previousValue: null,
        newValue: newState.tip,
      },
    ];
  }

  const reasons: CalculatorTipEvolutionReason[] = [];

  if (previousState.tip !== newState.tip) {
    let code = "tip_type_changed";
    let label = "Calculator tip type changed";

    if (
      previousState.tip === "No Bet" &&
      newState.tip !== "No Bet"
    ) {
      code = "tip_added";
      label = "Calculator tip became qualified";
    } else if (
      previousState.tip !== "No Bet" &&
      newState.tip === "No Bet"
    ) {
      code = "tip_removed";
      label = "Calculator tip no longer qualified";
    }

    reasons.push({
      code,
      label,
      previousValue: previousState.tip,
      newValue: newState.tip,
    });
  }

  if (previousState.runnerId !== newState.runnerId) {
    reasons.push({
      code: "selection_changed",
      label: "Top calculator selection changed",
      previousValue: previousState.runnerId,
      newValue: newState.runnerId,
    });
  }

  if (previousState.horseId !== newState.horseId) {
    reasons.push({
      code: "horse_changed",
      label: "Top calculator horse changed",
      previousValue: previousState.horseId,
      newValue: newState.horseId,
    });
  }

  if (previousState.score !== newState.score) {
    reasons.push({
      code:
        Number(newState.score || 0) >
        Number(previousState.score || 0)
          ? "score_increased"
          : "score_decreased",
      label: "Top selection score changed",
      previousValue: previousState.score,
      newValue: newState.score,
    });
  }

  if (
    previousState.winPercent !==
    newState.winPercent
  ) {
    reasons.push({
      code: "win_percent_changed",
      label: "Win probability changed",
      previousValue: previousState.winPercent,
      newValue: newState.winPercent,
    });
  }

  if (
    previousState.placePercent !==
    newState.placePercent
  ) {
    reasons.push({
      code: "place_percent_changed",
      label: "Place probability changed",
      previousValue: previousState.placePercent,
      newValue: newState.placePercent,
    });
  }

  if (previousState.gap !== newState.gap) {
    reasons.push({
      code: "gap_changed",
      label: "Score gap changed",
      previousValue: previousState.gap,
      newValue: newState.gap,
    });
  }

  if (
    previousState.confidencePercent !==
    newState.confidencePercent
  ) {
    reasons.push({
      code:
        Number(newState.confidencePercent || 0) >
        Number(previousState.confidencePercent || 0)
          ? "confidence_increased"
          : "confidence_decreased",
      label: "Race confidence changed",
      previousValue:
        previousState.confidencePercent,
      newValue: newState.confidencePercent,
    });
  }

  if (
    previousState.confidenceTier !==
    newState.confidenceTier
  ) {
    reasons.push({
      code: "confidence_tier_changed",
      label: "Race confidence tier changed",
      previousValue:
        previousState.confidenceTier,
      newValue: newState.confidenceTier,
    });
  }

  if (
    previousState.scoringVersion !==
    newState.scoringVersion
  ) {
    reasons.push({
      code: "scoring_version_changed",
      label: "Calculator scoring version changed",
      previousValue:
        previousState.scoringVersion,
      newValue: newState.scoringVersion,
    });
  }

  return reasons;
}

function getCalculatorTipEvolutionReasonCode(
  reasons: CalculatorTipEvolutionReason[],
): string | null {
  const priority = [
    "initial_state",
    "tip_removed",
    "tip_added",
    "tip_type_changed",
    "selection_changed",
    "horse_changed",
    "confidence_tier_changed",
    "confidence_decreased",
    "confidence_increased",
    "score_decreased",
    "score_increased",
    "gap_changed",
    "win_percent_changed",
    "place_percent_changed",
    "scoring_version_changed",
  ];

  for (const code of priority) {
    if (reasons.some((reason) => reason.code === code)) {
      return code;
    }
  }

  return reasons[0]?.code || null;
}

async function buildCalculatorTipEvolutionStateHash({
  raceId,
  state,
}: {
  raceId: number;
  state: CalculatorTipEvolutionState;
}) {
  const hashInput = JSON.stringify({
    raceId: Number(raceId),
    tip: state.tip,
    runnerId: state.runnerId,
    horseId: state.horseId,
    score: state.score,
    winPercent: state.winPercent,
    placePercent: state.placePercent,
    gap: state.gap,
    confidencePercent: state.confidencePercent,
    confidenceTier: state.confidenceTier,
    scoringVersion: state.scoringVersion,
  });

  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(hashInput),
  );

  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function parseCalculatorTipEvolutionState(
  value: unknown,
): CalculatorTipEvolutionState | null {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value)
  ) {
    return null;
  }

  const row = value as Record<string, unknown>;

  return {
    tip: String(row.tip || "No Bet"),

    runnerId:
      row.runnerId !== null &&
      row.runnerId !== undefined
        ? Number(row.runnerId)
        : null,

    horseId:
      row.horseId !== null &&
      row.horseId !== undefined
        ? Number(row.horseId)
        : null,

    score: normaliseEvolutionNumber(
      row.score as number | null,
    ),

    winPercent: normaliseEvolutionNumber(
      row.winPercent as number | null,
    ),

    placePercent: normaliseEvolutionNumber(
      row.placePercent as number | null,
    ),

    gap: normaliseEvolutionNumber(
      row.gap as number | null,
    ),

    confidencePercent: normaliseEvolutionNumber(
      row.confidencePercent as number | null,
    ),

    confidenceTier:
      row.confidenceTier !== null &&
      row.confidenceTier !== undefined
        ? String(row.confidenceTier)
        : null,

    scoringVersion:
      String(
        row.scoringVersion ||
          SMARTPUNT_SCORING_VERSION,
      ),
  };
}

async function recordCalculatorTipEvolution({
  raceId,
  scoredRunners,
  raceConfidence,
  qualifiedTip,
  changedAt,
}: {
  raceId: number;
  scoredRunners: ReturnType<typeof calculateRaceScores>;
  raceConfidence: {
    tier: string;
    confidencePercent: number;
    gap: number;
  };
  qualifiedTip: ReturnType<typeof getQualifiedCalculatorTip>;
  changedAt: string;
}) {
  const newState =
    buildCalculatorTipEvolutionState({
      scoredRunners,
      raceConfidence,
      qualifiedTip,
    });

  const latestRows = (await serviceRoleSelect(
    `calculator_tip_evolution?select=id,new_snapshot_json,state_hash&race_id=eq.${Number(
      raceId,
    )}&order=changed_at.desc,id.desc&limit=1`,
  )) as Array<{
    id: number;
    new_snapshot_json: unknown;
    state_hash: string;
  }> | null;

  const latestRow = latestRows?.[0] || null;

  const previousState =
    parseCalculatorTipEvolutionState(
      latestRow?.new_snapshot_json,
    );

  const stateHash =
    await buildCalculatorTipEvolutionStateHash({
      raceId,
      state: newState,
    });

  if (
    latestRow?.state_hash &&
    latestRow.state_hash === stateHash
  ) {
    return;
  }

  const reasons =
    buildCalculatorTipEvolutionReasons(
      previousState,
      newState,
    );

  if (previousState && reasons.length === 0) {
    return;
  }

  const reasonCode =
    getCalculatorTipEvolutionReasonCode(reasons);

  await serviceRoleFetch(
    "calculator_tip_evolution",
    {
      method: "POST",
      headers: {
        Prefer: "return=minimal",
      },
      body: JSON.stringify({
        race_id: Number(raceId),

        runner_id: newState.runnerId,
        horse_id: newState.horseId,

        event_type: "state_change",

        previous_tip:
          previousState?.tip || null,

        new_tip: newState.tip,

        previous_runner_id:
          previousState?.runnerId || null,

        new_runner_id:
          newState.runnerId,

        previous_horse_id:
          previousState?.horseId || null,

        new_horse_id:
          newState.horseId,

        previous_score:
          previousState?.score ?? null,

        new_score:
          newState.score,

        previous_win_percent:
          previousState?.winPercent ?? null,

        new_win_percent:
          newState.winPercent,

        previous_place_percent:
          previousState?.placePercent ?? null,

        new_place_percent:
          newState.placePercent,

        previous_gap:
          previousState?.gap ?? null,

        new_gap:
          newState.gap,

        previous_confidence_percent:
          previousState?.confidencePercent ??
          null,

        new_confidence_percent:
          newState.confidencePercent,

        previous_confidence_tier:
          previousState?.confidenceTier ??
          null,

        new_confidence_tier:
          newState.confidenceTier,

        scoring_version:
          newState.scoringVersion,

        previous_snapshot_json:
          previousState,

        new_snapshot_json:
          newState,

        change_reasons_json:
          reasons,

        state_hash:
          stateHash,

        changed_at:
          changedAt,

        reason_code:
          reasonCode,
      }),
    },
  );
}
type CalculatorSnapshotWriteReason =
  | "initial_publish"
  | "race_day_release"
  | "approved_live_refresh"
  | "draft_preparation";

async function saveCalculatorPredictionsForRace(
  raceId: number,
  {
    writeReason,
    excludeScratched = false,
    saveClassificationSnapshot = false,
    skipPowerRatingWrite = false,
    skipTipEvolutionWrite = false,
    preserveExistingVersion = false,
    calculationOnly = false,
    internalDatabaseClient,
  }: {
    writeReason: CalculatorSnapshotWriteReason;
    excludeScratched?: boolean;
    saveClassificationSnapshot?: boolean;
    skipPowerRatingWrite?: boolean;
    skipTipEvolutionWrite?: boolean;
    preserveExistingVersion?: boolean;
    calculationOnly?: boolean;
    internalDatabaseClient?: Awaited<ReturnType<typeof createClient>>;
  },
) {
   if (
    internalDatabaseClient &&
    (
      !calculationOnly ||
      !excludeScratched ||
      (
        writeReason !== "approved_live_refresh" &&
        writeReason !== "draft_preparation"
      )
    )
  ) {
    throw new Error(
      "SmartPunt blocked an invalid internal calculator request.",
    );
  }

  if (
    writeReason === "draft_preparation" &&
    (
      !internalDatabaseClient ||
      !calculationOnly ||
      !excludeScratched ||
      saveClassificationSnapshot ||
      !skipPowerRatingWrite ||
      !skipTipEvolutionWrite ||
      !preserveExistingVersion
    )
  ) {
    throw new Error(
      "SmartPunt blocked an unsafe draft preparation request.",
    );
  }

  const supabase =
    internalDatabaseClient ?? (await createClient());

  function chunkIds(ids: number[], size = 200) {
    const cleanIds = Array.from(new Set(ids.map(Number).filter(Boolean)));
    const chunks: number[][] = [];

    for (let i = 0; i < cleanIds.length; i += size) {
      chunks.push(cleanIds.slice(i, i + size));
    }

    return chunks;
  }

  async function fetchRowsByIds<T>(table: string, ids: number[]) {
    const rows: T[] = [];

    for (const idChunk of chunkIds(ids)) {
      const { data, error } = await supabase
        .from(table)
        .select("*")
        .in("id", idChunk);

      if (error) {
        throw new Error(error.message);
      }

      rows.push(...((data ?? []) as T[]));
    }

    return rows;
  }

  const manualRefreshState =
    !calculationOnly &&
    writeReason === "approved_live_refresh" &&
    process.env.SMARTPUNT_V1_TRANSACTIONAL_MANUAL_REFRESH ===
      "enabled"
      ? await serviceRoleFetch(
          "rpc/smartpunt_read_prediction_state",
          {
            method: "POST",
            body: JSON.stringify({
              p_race_id: raceId,
            }),
          },
        )
      : null;

  const { data: activeRaceRow, error: activeRaceError } = await supabase
    .from("races")
    .select("*")
    .eq("id", raceId)
    .single();

  if (activeRaceError || !activeRaceRow) {
    throw new Error(
      activeRaceError?.message || "Race not found for calculator prediction snapshot.",
    );
  }

  const activeRace = activeRaceRow as Race;

  /*
   * SMARTPUNT SNAPSHOT WRITE GUARD
   *
   * Calculator predictions become subscriber-facing at
   * Start Race Day and must remain frozen afterwards.
   *
   * The only permitted post-release rewrite is an
   * approved pre-race refresh caused by legitimate race
   * changes such as:
   * - track-condition changes;
   * - scratchings / reinstatements;
   * - resulting place-term changes.
   *
   * Same-day results, settlement, reporting or unrelated
   * admin activity must never rewrite a released snapshot.
   */
  const {
    data: snapshotMeeting,
    error: snapshotMeetingError,
  } = await supabase
    .from("meetings")
    .select("id, calculator_released_at")
    .eq("id", Number(activeRace.meeting_id))
    .maybeSingle();

  if (snapshotMeetingError) {
    throw new Error(snapshotMeetingError.message);
  }

  if (!snapshotMeeting) {
    throw new Error(
      "Meeting not found for Calculator prediction snapshot.",
    );
  }

  const meetingIsReleased =
    Boolean(snapshotMeeting.calculator_released_at);

  if (writeReason === "draft_preparation") {
    if (
      meetingIsReleased ||
      String(activeRace.status || "")
        .trim()
        .toLowerCase() !== "draft"
    ) {
      throw new Error(
        "SmartPunt draft preparation requires an unpublished race and unreleased meeting.",
      );
    }
  }

  const transactionalManualRefreshEnabled =
    process.env.SMARTPUNT_V1_TRANSACTIONAL_MANUAL_REFRESH ===
      "enabled";

  const useTransactionalManualRefresh =
    transactionalManualRefreshEnabled &&
    !calculationOnly &&
    meetingIsReleased &&
    writeReason === "approved_live_refresh";

  if (
    useTransactionalManualRefresh &&
    (
      !excludeScratched ||
      skipPowerRatingWrite ||
      preserveExistingVersion
    )
  ) {
    throw new Error(
      "SmartPunt blocked a live refresh that does not meet transactional saving requirements.",
    );
  }

  let manualScheduledStartUtc: string | null = null;

  let manualScheduleInput:
    Parameters<typeof resolvePuntingFormRaceSchedule>[0]
    | null = null;

  if (useTransactionalManualRefresh) {
    const meetingRows = await serviceRoleFetch(
      `meetings?id=eq.${Number(activeRace.meeting_id)}&select=id,meeting_date`,
    );

    const meetingMappings = await serviceRoleFetch(
      `pf_meeting_map?smartpunt_meeting_id=eq.${Number(activeRace.meeting_id)}&select=pf_meeting_id,smartpunt_meeting_id`,
    );

    const raceMappings = await serviceRoleFetch(
      `pf_race_map?smartpunt_race_id=eq.${raceId}&select=pf_race_id,pf_meeting_id,smartpunt_race_id`,
    );

    if (
      !Array.isArray(meetingRows) ||
      meetingRows.length !== 1 ||
      !Array.isArray(meetingMappings) ||
      meetingMappings.length > 1 ||
      !Array.isArray(raceMappings) ||
      raceMappings.length > 1
    ) {
      throw new Error(
        "Unable to verify manual refresh race identity.",
      );
    }

    const meetingMapping = meetingMappings[0] ?? null;
    const raceMapping = raceMappings[0] ?? null;

    if (
      raceMapping &&
      (
        !meetingMapping ||
        String(raceMapping.pf_meeting_id) !==
          String(meetingMapping.pf_meeting_id)
      )
    ) {
      throw new Error(
        "Manual refresh Punting Form mappings disagree.",
      );
    }

    manualScheduleInput = {
      raceId,
      meetingDate: meetingRows[0].meeting_date,
      raceNumber: Number(activeRace.race_number),
      pfMeetingId:
        meetingMapping?.pf_meeting_id ?? null,
      pfRaceId:
        raceMapping?.pf_race_id ?? null,
    };

    const schedule =
      await resolvePuntingFormRaceSchedule(
        manualScheduleInput,
      );
    if (schedule.status === "START_TIME_PASSED") {
      throw new Error(
        "SmartPunt blocked a prediction refresh after the scheduled race start.",
      );
    }

    if (schedule.status === "BEFORE_START") {
      if (
        !manualRefreshState ||
        manualRefreshState.status !== "READY" ||
        Number(manualRefreshState.race_id) !== raceId ||
        manualRefreshState.race_status !== "published" ||
        manualRefreshState.meeting_date !==
          meetingRows[0].meeting_date ||
        manualRefreshState.calculator_released !== true ||
        !/^[a-f0-9]{32}$/.test(
          String(manualRefreshState.scoring_fingerprint),
        ) ||
        !/^[a-f0-9]{32}$/.test(
          String(
            manualRefreshState.prediction_state_fingerprint,
          ),
        )
      ) {
        throw new Error(
          "Invalid manual refresh prediction state.",
        );
      }

      manualScheduledStartUtc =
        schedule.scheduledStartUtc;
    }
  }

  if (
    meetingIsReleased &&
    writeReason !== "approved_live_refresh"
  ) {
    throw new Error(
      "SmartPunt blocked an attempt to overwrite a released Calculator snapshot.",
    );
  }

  if (
    !meetingIsReleased &&
    writeReason === "approved_live_refresh"
  ) {
    throw new Error(
      "SmartPunt blocked a live Calculator refresh because this meeting has not been released yet.",
    );
  }

  if (writeReason === "approved_live_refresh") {
    if (
      String(activeRace.status || "")
        .trim()
        .toLowerCase() !== "published"
    ) {
      throw new Error(
        "SmartPunt blocked a live Calculator refresh because this race is no longer open.",
      );
    }

    const {
      data: existingResult,
      error: existingResultError,
    } = await supabase
      .from("race_runners")
      .select("id")
      .eq("race_id", Number(raceId))
      .not("finishing_position", "is", null)
      .limit(1)
      .maybeSingle();

    if (existingResultError) {
      throw new Error(existingResultError.message);
    }

    if (existingResult) {
      throw new Error(
        "SmartPunt blocked a Calculator refresh because this race has started being resulted.",
      );
    }
  }

  const { data: fieldRows, error: fieldError } = await supabase
    .from("race_runners")
    .select("*")
    .eq("race_id", raceId);

  if (fieldError) {
    throw new Error(fieldError.message);
  }

  const fieldRunners = (fieldRows ?? []) as Runner[];

  const activeHorseIds = fieldRunners
    .map((runner) => Number(runner.horse_id))
    .filter(Boolean);

  const historyRunners: Runner[] = [];

  for (const horseIdChunk of chunkIds(activeHorseIds)) {
    const { data: historyRows, error: historyError } = await supabase
      .from("race_runners")
      .select("*")
      .in("horse_id", horseIdChunk)
      .not("finishing_position", "is", null);

    if (historyError) {
      throw new Error(historyError.message);
    }

    historyRunners.push(
      ...((historyRows ?? []) as Runner[]).filter(
        (runner) => Number(runner.race_id) !== Number(raceId),
      ),
    );
  }

  const runnerMap = new Map<number, Runner>();

  [...historyRunners, ...fieldRunners].forEach((runner) => {
    runnerMap.set(Number(runner.id), runner);
  });

  const runners = Array.from(runnerMap.values());

  const raceIds = Array.from(
    new Set([
      Number(activeRace.id),
      ...runners.map((runner) => Number(runner.race_id)).filter(Boolean),
    ]),
  );

  const races = await fetchRowsByIds<Race>("races", raceIds);

  const meetingIds = Array.from(
    new Set([
      Number(activeRace.meeting_id),
      ...races.map((race) => Number(race.meeting_id)).filter(Boolean),
    ]),
  );

  const meetings = await fetchRowsByIds<Meeting>("meetings", meetingIds);

  const horses = await fetchRowsByIds<Horse>("horses", activeHorseIds);

  const activeJockeyNames = Array.from(
    new Set(
      fieldRunners
        .map((runner) => String(runner.jockey_name || "").trim())
        .filter(Boolean),
    ),
  );

  let jockeyProfiles: any[] = [];

  if (activeJockeyNames.length) {
const jockeyRows: any[] = [];

    for (const nameChunk of chunkIds(
      activeJockeyNames.map((_, index) => index + 1),
    )) {
      const names = nameChunk
        .map((index) => activeJockeyNames[index - 1])
        .filter(Boolean);

      const { data, error } = await supabase
        .from("jockey_profiles")
        .select("*")
        .in("jockey_name", names);

      if (error) {
        throw new Error(error.message);
      }

      jockeyRows.push(...((data ?? []) as any[]));
    }

    jockeyProfiles = jockeyRows;
  }

  const runnersForScoring = excludeScratched
    ? runners.filter(
        (runner) =>
          Number(runner.race_id) !== Number(raceId) || !runner.scratched,
      )
    : runners;

  const scoringInputs = {
    activeRace,
    races,
    runners: runnersForScoring,
    horses,
    meetings,
    jockeyProfiles,
  };

  const scoringCapture =
    calculationOnly &&
    writeReason === "draft_preparation" &&
    process.env.SMARTPUNT_V1_DRAFT_SCORING_CAPTURE_RACE_ID ===
      String(raceId)
      ? {
          scoringInputs: structuredClone(scoringInputs),
          originalField: structuredClone(fieldRunners),
        }
      : null;

  const scoredRunners = calculateRaceScores(scoringInputs);

if (!scoredRunners.length) {
  throw new Error(
    `Calculator snapshot produced zero scored runners for race ${raceId}. ` +
      `Current field runners: ${fieldRunners.length}. ` +
      `Active field runners: ${
        fieldRunners.filter(
          (runner) => runner.scratched !== true,
        ).length
      }.`,
  );
}

  const now = new Date().toISOString();
  const snapshotBatchId = crypto.randomUUID();

  const meetingForSnapshot =
    meetings.find(
      (meeting) => Number(meeting.id) === Number(activeRace.meeting_id),
    ) || null;

  const effectiveTrackCondition =
    activeRace.track_condition ||
    meetingForSnapshot?.track_condition ||
    null;

const raceConfidence = calculateRaceConfidence(scoredRunners, {
  trackCondition: effectiveTrackCondition,
  raceName: activeRace.race_name || "",
  placeTerms: (activeRace as any)?.place_terms || "top_3",
});

const qualifiedTip = getQualifiedCalculatorTip(scoredRunners, {
  trackCondition: effectiveTrackCondition,
  raceName: activeRace.race_name || "",
  placeTerms:
    (activeRace as any)?.place_terms || "top_3",
  meetingDate:
    meetingForSnapshot?.meeting_date || null,
});


  async function recordPredictionSnapshotSideEffects() {
    if (!skipTipEvolutionWrite) {
      try {
        await recordCalculatorTipEvolution({
          raceId,
          scoredRunners,
          raceConfidence,
          qualifiedTip,
          changedAt: now,
        });
      } catch (tipEvolutionError) {
        console.error(
          "Calculator tip evolution recording failed:",
          tipEvolutionError,
        );

        throw tipEvolutionError;
      }
    }

    if (saveClassificationSnapshot) {
      const activeRunnerCount = fieldRunners.filter(
        (runner) => runner.scratched !== true,
      ).length;

      await saveResearchSnapshots({
        race: activeRace,
        meeting: meetingForSnapshot,
        activeRunnerCount,
        scoredRunners,
        raceConfidence,
        qualifiedTip,
        snapshotAt: now,
        snapshotBatchId,
      });
    }
  }


function getSmartPuntTipType(runnerId: number) {
    if (!qualifiedTip || Number(qualifiedTip.runner.id) !== Number(runnerId)) {
      return "No Bet";
    }

    return qualifiedTip.type;
  }

  function isSmartPuntTip(runnerId: number) {
    return getSmartPuntTipType(runnerId) !== "No Bet";
  }

  function getRaceGapForRunner(runnerId: number) {
    if (
      qualifiedTip &&
      Number(qualifiedTip.runner.id) === Number(runnerId)
    ) {
      return Number(qualifiedTip.gap || raceConfidence.gap || 0);
    }

    return raceConfidence.gap;
  }
  const powerRankedRunners = [...scoredRunners]
    .filter(
      (runner) =>
        runner.smartpunt_power_rating !== null &&
        runner.smartpunt_power_rating !== undefined,
    )
    .sort((a, b) => {
      const powerGap =
        Number(b.smartpunt_power_rating || 0) -
        Number(a.smartpunt_power_rating || 0);

      if (powerGap !== 0) return powerGap;

      return Number(b.score || 0) - Number(a.score || 0);
    });

  const powerRankByRunnerId = new Map<number, number>();

  powerRankedRunners.forEach((runner, index) => {
    powerRankByRunnerId.set(Number(runner.id), index + 1);
  });

  const powerRatingPayload = scoredRunners.map((runner) => ({
    race_id: Number(runner.race_id),
    runner_id: Number(runner.id),
    horse_id: Number(runner.horse_id),
    meeting_name: meetingForSnapshot?.meeting_name || null,
    meeting_date: meetingForSnapshot?.meeting_date || null,
    race_number: Number(activeRace.race_number),
    race_name: activeRace.race_name || null,
    distance_m: activeRace.distance_m || null,
    track_condition: effectiveTrackCondition,
    horse_name: runner.horse_name || null,
    power_rating: runner.smartpunt_power_rating ?? null,
    power_rank: powerRankByRunnerId.get(Number(runner.id)) || null,
    finishing_position: null,
    won: false,
    placed: false,
    snapshot_at: now,
    settled_at: null,
    updated_at: now,
  }));

  const payload = scoredRunners.map((runner) => ({
    race_id: Number(runner.race_id),
    runner_id: Number(runner.id),
    horse_id: Number(runner.horse_id),
    scoring_version: SMARTPUNT_SCORING_VERSION,
    score: Number(runner.score),
    rank: Number(runner.rank),
    win_percent: Number(runner.winPercent),
    place_percent: Number(runner.placePercent),
    recent_form_score: Number(runner.components.recentForm),
    distance_score: Number(runner.components.distance),
    track_score: Number(runner.components.track),
    condition_score: Number(runner.components.condition),
    barrier_score: Number(runner.components.barrier),
    weight_score: Number(runner.components.weight),
    jockey_score: Number(runner.components.jockey),
    trainer_score: Number(runner.components.trainer),
    is_smartpunt_tip: isSmartPuntTip(Number(runner.id)),
    smartpunt_tip_type: getSmartPuntTipType(Number(runner.id)),
    race_gap: getRaceGapForRunner(Number(runner.id)),
    race_confidence_tier: raceConfidence.tier,
    race_confidence_percent: raceConfidence.confidencePercent,
    race_confidence_factors: raceConfidence.factors,
    suggested_bet: raceConfidence.suggestedBet,
    audit_json: runner.audit,
    predicted_at: now,
    finishing_position: null,
    won: null,
    placed: null,
    settled_at: null,
    updated_at: now,
  }));

  if (calculationOnly) {
    return {
      raceId: Number(raceId),
      scoringVersion: SMARTPUNT_SCORING_VERSION,
      calculatedAt: now,
      calculatorPredictions: payload,
      powerRatingPredictions: powerRatingPayload,
      scoringCapture,
    };
  }
  if (
    useTransactionalManualRefresh &&
    manualScheduledStartUtc !== null
  ) {
    if (
      manualScheduleInput === null ||
      manualRefreshState === null
    ) {
      throw new Error(
        "Missing verified manual refresh schedule or prediction state.",
      );
    }

    const finalSchedule =
      await resolvePuntingFormRaceSchedule(
        manualScheduleInput,
      );

    if (
      finalSchedule.status !== "BEFORE_START" ||
      finalSchedule.scheduledStartUtc !==
        manualScheduledStartUtc
    ) {
      throw new Error(
        "Race schedule changed during calculation. Refresh rejected.",
      );
    }

    if (
      Date.now() >=
      new Date(manualScheduledStartUtc).getTime()
    ) {
      throw new Error(
        "Race start reached before prediction saving.",
      );
    }

    const saveResult = await serviceRoleFetch(
      "rpc/smartpunt_save_shared_predictions",
      {
        method: "POST",
        body: JSON.stringify({
          p_race_id: raceId,

          p_expected_fingerprint:
            manualRefreshState.scoring_fingerprint,

          p_scheduled_start:
            manualScheduledStartUtc,

          p_scoring_version:
            SMARTPUNT_SCORING_VERSION,

          p_calculator_predictions:
            payload,

          p_power_predictions:
            powerRatingPayload,

          p_refresh_mode:
            "manual_refresh",

          p_expected_prediction_state:
            manualRefreshState.prediction_state_fingerprint,
        }),
      },
    );

    if (
      !saveResult ||
      saveResult.status !== "APPLIED" ||
      Number(saveResult.race_id) !== raceId ||
      saveResult.scoring_version !==
        SMARTPUNT_SCORING_VERSION ||
      Number(saveResult.calculator_predictions) !==
        payload.length ||
      Number(saveResult.power_rating_predictions) !==
        powerRatingPayload.length ||
      Number(saveResult.audit_records_completed) !== 0
    ) {
      throw new Error(
        "Unexpected transactional prediction saving response.",
      );
    }

    console.info(
      "[SmartPunt Transactional Manual Refresh]",
      {
        raceId,
        calculatorPredictions:
          saveResult.calculator_predictions,
        powerPredictions:
          saveResult.power_rating_predictions,
        refreshedAt:
          saveResult.refreshed_at,
      },
    );

    await recordPredictionSnapshotSideEffects();

    return;
  }

  if (useTransactionalManualRefresh) {
    if (
      manualScheduleInput === null ||
      manualScheduleInput.pfMeetingId !== null ||
      manualScheduleInput.pfRaceId !== null ||
      manualScheduledStartUtc !== null
    ) {
      throw new Error(
        "SmartPunt blocked an unsafe legacy prediction refresh fallback.",
      );
    }

    console.info(
      "[SmartPunt Unmapped Manual Refresh]",
      {
        raceId,
        reason: "No Punting Form mapping",
      },
    );
  }

  try {
    if (!preserveExistingVersion) {
      await serviceRoleDelete(
        `calculator_predictions?race_id=eq.${raceId}&scoring_version=eq.${encodeURIComponent(
          SMARTPUNT_SCORING_VERSION,
        )}`,
      );
    }

    await serviceRoleFetch("calculator_predictions", {
      method: "POST",
      headers: {
        Prefer: "return=minimal",
      },
      body: JSON.stringify(payload),
    });
  } catch (error) {
    console.error("Failed saving calculator prediction snapshot", {
      raceId,
      scoringVersion: SMARTPUNT_SCORING_VERSION,
      error,
    });

    throw error;
  }

  if (!skipPowerRatingWrite) {
    await serviceRoleDelete(`power_rating_predictions?race_id=eq.${raceId}`);

    await serviceRoleFetch("power_rating_predictions", {
      method: "POST",
      headers: {
        Prefer: "return=minimal",
      },
      body: JSON.stringify(powerRatingPayload),
    });
  }

  await recordPredictionSnapshotSideEffects();
}
export async function calculateDraftPredictions(
  raceId: number,
  automationSecret: string,
) {
  const { createHash, timingSafeEqual } =
    await import("node:crypto");

  const expectedSecret =
    process.env.SMARTPUNT_V1_AUTOMATION_SECRET;

  if (
    !expectedSecret ||
    expectedSecret.length < 32 ||
    typeof automationSecret !== "string"
  ) {
    throw new Error("Unauthorised draft preparation.");
  }

  const suppliedHash = createHash("sha256")
    .update(automationSecret)
    .digest();

  const expectedHash = createHash("sha256")
    .update(expectedSecret)
    .digest();

  if (!timingSafeEqual(suppliedHash, expectedHash)) {
    throw new Error("Unauthorised draft preparation.");
  }

  if (
    process.env.SMARTPUNT_V1_DRAFT_PREPARATION !==
    "enabled"
  ) {
    throw new Error("Draft preparation is disabled.");
  }

  if (!Number.isSafeInteger(raceId) || raceId <= 0) {
    throw new Error("Invalid draft race ID.");
  }

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey =
    process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (
    !url ||
    !serviceKey ||
    new URL(url).origin !==
      "https://fmjzbtnvusbzmdwxzxlu.supabase.co"
  ) {
    throw new Error("Invalid V1 database configuration.");
  }

  const { createClient: createInternalClient } =
    await import("@supabase/supabase-js");

  const supabase = createInternalClient(
    url,
    serviceKey,
    {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    },
  );

  // Verify draft race identity.

  const { data: race, error: raceError } =
    await supabase
      .from("races")
      .select(
        "id, meeting_id, race_number, status, abandoned_at",
      )
      .eq("id", raceId)
      .single();

  if (
    raceError ||
    !race ||
    race.status !== "draft" ||
    race.abandoned_at !== null
  ) {
    throw new Error("Race is not an eligible draft.");
  }

  const { data: meeting, error: meetingError } =
    await supabase
      .from("meetings")
      .select(
        "meeting_date, calculator_released_at, abandoned_at",
      )
      .eq("id", race.meeting_id)
      .single();

  if (
    meetingError ||
    !meeting ||
    meeting.calculator_released_at !== null ||
    meeting.abandoned_at !== null
  ) {
    throw new Error("Meeting is not an eligible draft.");
  }

  // Require explicit Punting Form mappings.

  const {
    data: meetingMapping,
    error: meetingMappingError,
  } = await supabase
    .from("pf_meeting_map")
    .select(
      "pf_meeting_id, smartpunt_meeting_id",
    )
    .eq("smartpunt_meeting_id", race.meeting_id)
    .maybeSingle();

  const {
    data: raceMapping,
    error: raceMappingError,
  } = await supabase
    .from("pf_race_map")
    .select(
      "pf_race_id, pf_meeting_id, smartpunt_race_id",
    )
    .eq("smartpunt_race_id", raceId)
    .maybeSingle();

  if (
    meetingMappingError ||
    raceMappingError ||
    !meetingMapping ||
    !raceMapping ||
    !meetingMapping.pf_meeting_id ||
    !raceMapping.pf_race_id ||
    String(raceMapping.pf_meeting_id) !==
      String(meetingMapping.pf_meeting_id)
  ) {
    throw new Error(
      "Unable to verify draft Punting Form mappings.",
    );
  }

  const scheduleInput = {
    raceId,
    meetingDate: meeting.meeting_date,
    raceNumber: Number(race.race_number),
    pfMeetingId: meetingMapping.pf_meeting_id,
    pfRaceId: raceMapping.pf_race_id,
  };

  const schedule =
    await resolvePuntingFormRaceSchedule(
      scheduleInput,
    );

  if (
    schedule.status !== "BEFORE_START" ||
    String(schedule.pfMeetingId) !==
      String(meetingMapping.pf_meeting_id) ||
    String(schedule.pfRaceId) !==
      String(raceMapping.pf_race_id) ||
    !schedule.scheduledStartUtc
  ) {
    throw new Error(
      "Draft race schedule could not be verified.",
    );
  }

  const scheduledStart =
    schedule.scheduledStartUtc;

  const scheduledStartMs =
    Date.parse(scheduledStart);

  if (
    !Number.isFinite(scheduledStartMs) ||
    Date.now() >= scheduledStartMs
  ) {
    throw new Error("Draft race has commenced.");
  }

  // Capture the original scoring and prediction states.

  async function readFingerprints() {
    const { data: state, error } =
      await supabase.rpc(
        "smartpunt_read_prediction_state",
        {
          p_race_id: raceId,
        },
      );

    if (
      error ||
      !state ||
      state.status !== "READY" ||
      Number(state.race_id) !== raceId ||
      state.race_status !== "draft" ||
      state.meeting_date !== meeting?.meeting_date ||
      state.calculator_released !== false ||
      state.database_writes !== 0 ||
      state.calculator_recalculations !== 0 ||
      state.execution_authorised !== false ||
      typeof state.scoring_fingerprint !== "string" ||
      typeof state.prediction_state_fingerprint !== "string" ||
      !/^[a-f0-9]{32}$/.test(
        state.scoring_fingerprint,
      ) ||
      !/^[a-f0-9]{32}$/.test(
        state.prediction_state_fingerprint,
      )
    ) {
      throw new Error(
        error?.message ??
          "Unable to verify draft prediction state.",
      );
    }

    return {
      scoring: state.scoring_fingerprint,
      predictions: state.prediction_state_fingerprint,
    };
  }
  const initialState = await readFingerprints();

  async function verifyDraftGuard() {
    const { data: guard, error } =
      await supabase.rpc(
        "smartpunt_guard_draft_prediction",
        {
          p_race_id: raceId,
          p_expected_fingerprint:
            initialState.scoring,
          p_scheduled_start: scheduledStart,
        },
      );

    if (
      error ||
      !guard ||
      guard.status !== "PASS" ||
      Number(guard.race_id) !== raceId ||
      Number(guard.meeting_id) !==
        Number(race?.meeting_id) ||
      guard.race_status !== "draft" ||
      guard.fingerprint !== initialState.scoring ||
      guard.calculator_released !== false ||
      guard.publication_authorised !== false ||
      guard.database_writes !== 0 ||
      guard.calculator_recalculations !== 0 ||
      !Number.isSafeInteger(guard.active_runners) ||
      guard.active_runners < 2
    ) {
      throw new Error(
        error?.message ??
          "Draft preparation guard rejected the race.",
      );
    }

    return guard;
  }

  const initialGuard = await verifyDraftGuard();

  // Initial preparation must not overwrite predictions.

  const calculatorExisting = await supabase
    .from("calculator_predictions")
    .select("id", {
      count: "exact",
      head: true,
    })
    .eq("race_id", raceId);

  const powerExisting = await supabase
    .from("power_rating_predictions")
    .select("id", {
      count: "exact",
      head: true,
    })
    .eq("race_id", raceId);

  if (
    calculatorExisting.error ||
    powerExisting.error ||
    calculatorExisting.count !== 0 ||
    powerExisting.count !== 0
  ) {
    throw new Error(
      "Existing draft predictions require reconciliation.",
    );
  }

  // Use the existing scoring engine without saving.

  const calculation =
    await saveCalculatorPredictionsForRace(
      raceId,
      {
        writeReason: "draft_preparation",
        excludeScratched: true,
        calculationOnly: true,
        saveClassificationSnapshot: false,
        skipPowerRatingWrite: true,
        skipTipEvolutionWrite: true,
        preserveExistingVersion: true,
        internalDatabaseClient: supabase,
      },
    );

  if (
    !calculation ||
    calculation.raceId !== raceId ||
    calculation.scoringVersion !== "v7.4" ||
    !Array.isArray(
      calculation.calculatorPredictions,
    ) ||
    !Array.isArray(
      calculation.powerRatingPredictions,
    ) ||
    calculation.calculatorPredictions.length !==
      initialGuard.active_runners ||
    calculation.powerRatingPredictions.length !==
      initialGuard.active_runners
  ) {
    throw new Error(
      "Incomplete draft calculation payload.",
    );
  }

  // Validate both prediction models using the
  // existing database payload validator.

  const { data: validation, error: validationError } =
    await supabase.rpc(
      "smartpunt_validate_refresh_payload",
      {
        p_race_id: raceId,
        p_calculator_predictions:
          calculation.calculatorPredictions,
        p_power_predictions:
          calculation.powerRatingPredictions,
      },
    );

  if (
    validationError ||
    !validation ||
    validation.status !== "PASS" ||
    Number(validation.race_id) !== raceId ||
    validation.active_runners !==
      initialGuard.active_runners ||
    validation.calculator_predictions !==
      initialGuard.active_runners ||
    validation.power_predictions !==
      initialGuard.active_runners ||
    validation.database_writes !== 0
  ) {
    throw new Error(
      validationError?.message ??
        "Draft prediction validation failed.",
    );
  }

  // Independently verify the Power Rating context.

  if (
    calculation.powerRatingPredictions.some(
      (prediction) =>
        prediction.track_condition !==
          initialGuard.track_condition ||
        prediction.meeting_date !==
          meeting.meeting_date,
    )
  ) {
    throw new Error(
      "Draft Power Rating context mismatch.",
    );
  }

  // Recheck the schedule after calculation.

  const finalSchedule =
    await resolvePuntingFormRaceSchedule(
      scheduleInput,
    );

  if (
    finalSchedule.status !== "BEFORE_START" ||
    String(finalSchedule.pfMeetingId) !==
      String(schedule.pfMeetingId) ||
    String(finalSchedule.pfRaceId) !==
      String(schedule.pfRaceId) ||
    !finalSchedule.scheduledStartUtc ||
    Date.parse(finalSchedule.scheduledStartUtc) !==
      scheduledStartMs ||
    Date.now() >= scheduledStartMs
  ) {
    throw new Error(
      "Draft race schedule changed during calculation.",
    );
  }

  const finalGuard = await verifyDraftGuard();

  const finalState = await readFingerprints();

  if (
    finalState.scoring !== initialState.scoring ||
    finalState.predictions !==
      initialState.predictions ||
    finalGuard.active_runners !==
      initialGuard.active_runners ||
    finalGuard.track_condition !==
      initialGuard.track_condition ||
    Date.now() >= scheduledStartMs
  ) {
    throw new Error(
      "Draft calculation inputs changed. Retry required.",
    );
  }

  // Return the validated calculation.
  // No prediction saving or publication occurs here.

  return {
    success: true,
    mode: "DRAFT_CALCULATION_ONLY",
    status: "DRAFT_CALCULATION_READY",

    raceId,
    meetingId: Number(race.meeting_id),
    meetingDate: meeting.meeting_date,

    pfMeetingId: String(schedule.pfMeetingId),
    pfRaceId: String(schedule.pfRaceId),

    scheduled_start_utc: scheduledStart,

    scoringVersion: calculation.scoringVersion,

    scoring_fingerprint:
      initialState.scoring,

    prediction_state_fingerprint:
      initialState.predictions,

    track_condition:
      initialGuard.track_condition,

    active_runner_count:
      initialGuard.active_runners,

    calculatorPredictions:
      calculation.calculatorPredictions,

    powerRatingPredictions:
      calculation.powerRatingPredictions,

    calculatedAt: calculation.calculatedAt,
    scoringCapture: calculation.scoringCapture,

    calculator_coverage_matches: true,
    power_coverage_matches: true,

    calculator_released: false,
    publication_authorised: false,
    execution_authorised: false,

    database_writes: 0,
    calculator_recalculations: 1,
  };
}
export async function calculateMaintenancePredictions(
  raceId: number,
  automationSecret: string,
) {
  const { createHash, timingSafeEqual } =
    await import("node:crypto");

  const expectedSecret =
    process.env.SMARTPUNT_V1_AUTOMATION_SECRET;

  if (
    !expectedSecret ||
    expectedSecret.length < 32 ||
    typeof automationSecret !== "string"
  ) {
    throw new Error("Unauthorised maintenance request.");
  }

  const suppliedHash = createHash("sha256")
    .update(automationSecret)
    .digest();

  const expectedHash = createHash("sha256")
    .update(expectedSecret)
    .digest();

  if (!timingSafeEqual(suppliedHash, expectedHash)) {
    throw new Error("Unauthorised maintenance request.");
  }

  if (!Number.isSafeInteger(raceId) || raceId <= 0) {
    throw new Error("Invalid maintenance race ID.");
  }

  if (
    process.env.SMARTPUNT_V1_CALCULATION_TEST !== "enabled"
  ) {
    throw new Error("Maintenance calculation testing is disabled.");
  }

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (
    !url ||
    !serviceKey ||
    new URL(url).origin !==
      "https://fmjzbtnvusbzmdwxzxlu.supabase.co"
  ) {
    throw new Error("Invalid V1 database configuration.");
  }

  const { createClient: createInternalClient } =
    await import("@supabase/supabase-js");

  const supabase = createInternalClient(
    url,
    serviceKey,
    {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    },
  );

  const todayPerth = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Australia/Perth",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());

  const { data: race, error: raceError } = await supabase
    .from("races")
    .select("id, meeting_id, race_number, status, abandoned_at")
    .eq("id", raceId)
    .single();

  if (
    raceError ||
    !race ||
    race.status !== "published" ||
    race.abandoned_at !== null
  ) {
    throw new Error("Race is not eligible for calculation testing.");
  }

  const { data: meeting, error: meetingError } =
    await supabase
      .from("meetings")
      .select(
        "meeting_date, calculator_released_at, abandoned_at",
      )
      .eq("id", race.meeting_id)
      .single();

  if (
    meetingError ||
    !meeting ||
    meeting.meeting_date !== todayPerth ||
    !meeting.calculator_released_at ||
    meeting.abandoned_at !== null
  ) {
    throw new Error("Meeting is not eligible for calculation testing.");
  }

  const {
    data: meetingMapping,
    error: meetingMappingError,
  } = await supabase
    .from("pf_meeting_map")
    .select("pf_meeting_id, smartpunt_meeting_id")
    .eq("smartpunt_meeting_id", race.meeting_id)
    .maybeSingle();

  const {
    data: raceMapping,
    error: raceMappingError,
  } = await supabase
    .from("pf_race_map")
    .select(
      "pf_race_id, pf_meeting_id, smartpunt_race_id",
    )
    .eq("smartpunt_race_id", raceId)
    .maybeSingle();

  if (meetingMappingError || raceMappingError) {
    throw new Error(
      "Unable to verify Punting Form race mappings.",
    );
  }

  if (
    raceMapping &&
    (
      !meetingMapping ||
      String(raceMapping.pf_meeting_id) !==
        String(meetingMapping.pf_meeting_id)
    )
  ) {
    throw new Error(
      "Punting Form meeting and race mappings disagree.",
    );
  }

  const raceSchedule =
    await resolvePuntingFormRaceSchedule({
      raceId,
      meetingDate: meeting.meeting_date,
      raceNumber: Number(race.race_number),
      pfMeetingId:
        meetingMapping?.pf_meeting_id ?? null,
      pfRaceId:
        raceMapping?.pf_race_id ?? null,
    });

  if (raceSchedule.status !== "BEFORE_START") {
    throw new Error(
      "Maintenance calculation requires a mapped race before its scheduled start.",
    );
  }

  console.info(
    "[SmartPunt Maintenance Schedule]",
    {
      raceId,
      pfMeetingId: raceSchedule.pfMeetingId,
      pfRaceId: raceSchedule.pfRaceId,
      scheduledStartUtc:
        raceSchedule.scheduledStartUtc,
      status: raceSchedule.status,
    },
  );

  const { data: runners, error: runnerError } =
    await supabase
      .from("race_runners")
      .select(
        "id, scratched, finishing_position, settled_at, starting_price, won, placed",
      )
      .eq("race_id", raceId);

  if (runnerError || !runners) {
    throw new Error("Unable to verify race runners.");
  }

  if (
    runners.some(
      (runner) =>
        runner.finishing_position !== null ||
        runner.settled_at !== null ||
        runner.starting_price !== null ||
        runner.won === true ||
        runner.placed === true,
    )
  ) {
    throw new Error("Existing race results are protected.");
  }

  const activeRunnerIds = runners
    .filter((runner) => runner.scratched === false)
    .map((runner) => Number(runner.id))
    .sort((a, b) => a - b);

  if (activeRunnerIds.length < 2) {
    throw new Error("Insufficient active runners.");
  }

  const {
    data: predictionStateBefore,
    error: predictionStateBeforeError,
  } = await supabase.rpc(
    "smartpunt_read_prediction_state",
    {
      p_race_id: raceId,
    },
  );

  if (
    predictionStateBeforeError ||
    !predictionStateBefore ||
    predictionStateBefore.status !== "READY" ||
    Number(predictionStateBefore.race_id) !== raceId ||
    predictionStateBefore.race_status !== "published" ||
    predictionStateBefore.meeting_date !== todayPerth ||
    predictionStateBefore.calculator_released !== true ||
    predictionStateBefore.database_writes !== 0 ||
    predictionStateBefore.calculator_recalculations !== 0 ||
    predictionStateBefore.execution_authorised !== false ||
    typeof predictionStateBefore.scoring_fingerprint !== "string" ||
    !/^[a-f0-9]{32}$/.test(
      predictionStateBefore.scoring_fingerprint,
    ) ||
    typeof predictionStateBefore.prediction_state_fingerprint !== "string" ||
    !/^[a-f0-9]{32}$/.test(
      predictionStateBefore.prediction_state_fingerprint,
    )
  ) {
    throw new Error(
      "Unable to verify initial prediction state.",
    );
  }

  const result = await saveCalculatorPredictionsForRace(
    raceId,
    {
      writeReason: "approved_live_refresh",
      excludeScratched: true,
      calculationOnly: true,
      saveClassificationSnapshot: false,
      skipPowerRatingWrite: true,
      skipTipEvolutionWrite: true,
      preserveExistingVersion: true,
      internalDatabaseClient: supabase,
    },
  );

  if (!result) {
    throw new Error("Calculator returned no test payload.");
  }

  const {
    data: predictionStateAfter,
    error: predictionStateAfterError,
  } = await supabase.rpc(
    "smartpunt_read_prediction_state",
    {
      p_race_id: raceId,
    },
  );

  if (
    predictionStateAfterError ||
    !predictionStateAfter ||
    predictionStateAfter.status !== "READY" ||
    Number(predictionStateAfter.race_id) !== raceId ||
    predictionStateAfter.race_status !== "published" ||
    predictionStateAfter.meeting_date !== todayPerth ||
    predictionStateAfter.calculator_released !== true ||
    predictionStateAfter.database_writes !== 0 ||
    predictionStateAfter.calculator_recalculations !== 0 ||
    predictionStateAfter.execution_authorised !== false
  ) {
    throw new Error(
      "Unable to verify final prediction state.",
    );
  }

  if (
    predictionStateAfter.scoring_fingerprint !==
      predictionStateBefore.scoring_fingerprint ||
    predictionStateAfter.prediction_state_fingerprint !==
      predictionStateBefore.prediction_state_fingerprint
  ) {
    throw new Error(
      "Calculation inputs or predictions changed during calculation. Retry required.",
    );
  }

  const calculatorIds = result.calculatorPredictions
    .map((prediction) => prediction.runner_id)
    .sort((a, b) => a - b);

  const powerIds = result.powerRatingPredictions
    .map((prediction) => prediction.runner_id)
    .sort((a, b) => a - b);

  const calculatorCoverageMatches =
    JSON.stringify(calculatorIds) ===
    JSON.stringify(activeRunnerIds);

  const powerCoverageMatches =
    JSON.stringify(powerIds) ===
    JSON.stringify(activeRunnerIds);

  const missingPowerRatings =
    result.powerRatingPredictions
      .filter(
        (prediction) =>
          prediction.power_rating === null ||
          prediction.power_rank === null,
      )
      .map((prediction) => ({
        runner_id: prediction.runner_id,
        horse_name: prediction.horse_name,
      }));

  return {
    success: true,
    mode: "CALCULATION_ONLY",
    execution_authorised: false,
    database_writes: 0,
    calculator_recalculations: 1,
    active_runner_count: activeRunnerIds.length,
    calculator_coverage_matches: calculatorCoverageMatches,
    power_coverage_matches: powerCoverageMatches,
    missing_power_ratings: missingPowerRatings,

    scoring_fingerprint:
      predictionStateBefore.scoring_fingerprint,

    prediction_state_fingerprint:
      predictionStateBefore.prediction_state_fingerprint,

    scheduled_start_utc:
      raceSchedule.scheduledStartUtc,

    ...result,
  };
}
export async function loadCalculatorReportResultsAction(
  formData: FormData,
): Promise<void> {
  try {
    await requireRacingAdmin();

    const supabase = await createClient();

    const today = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Australia/Perth",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());

    const dateFrom = String(formData.get("from") ?? "").trim() || today;
    const dateTo = String(formData.get("to") ?? "").trim() || today;

    const { data: meetings, error: meetingsError } = await supabase
      .from("meetings")
      .select("id, meeting_date")
      .gte("meeting_date", dateFrom)
      .lte("meeting_date", dateTo);

    if (meetingsError) {
      throw new Error(meetingsError.message);
    }

    const meetingIds = Array.from(
      new Set((meetings || []).map((meeting: any) => Number(meeting.id)).filter(Boolean)),
    );

    if (!meetingIds.length) {
      revalidatePath("/admin/calculator-report");
      return;
    }

    const { data: races, error: racesError } = await supabase
      .from("races")
      .select("id, meeting_id, status")
      .in("meeting_id", meetingIds);

    if (racesError) {
      throw new Error(racesError.message);
    }

    const raceIds = Array.from(
      new Set((races || []).map((race: any) => Number(race.id)).filter(Boolean)),
    );

    if (!raceIds.length) {
      revalidatePath("/admin/calculator-report");
      return;
    }

    const { data: settledRunners, error: settledRunnerError } = await supabase
      .from("race_runners")
      .select("id, race_id, finishing_position, won, placed, settled_at")
      .in("race_id", raceIds);

    if (settledRunnerError) {
      throw new Error(settledRunnerError.message);
    }

    const resultedRunners = (settledRunners || []).filter(
      (runner: any) =>
        runner.finishing_position !== null &&
        runner.finishing_position !== undefined,
    );

    const resultedRaceIds = Array.from(
      new Set(resultedRunners.map((runner: any) => Number(runner.race_id)).filter(Boolean)),
    );

    for (const raceId of resultedRaceIds) {
      const predictionUpdates = resultedRunners
        .filter(
          (runner: any) =>
            Number(runner.race_id) === Number(raceId),
        )
        .map((runner: any) => ({
          id: Number(runner.id),
          finishing_position: runner.finishing_position,
          won: runner.won,
          placed: runner.placed,
          settled_at: runner.settled_at || null,
        }));

      if (predictionUpdates.length > 0) {
        await updateCalculatorPredictionResultsForRace(
          Number(raceId),
          predictionUpdates,
        );
      }
    }

    const { data: calculatorTips, error: tipsError } = await supabase
      .from("smartpunt_calculator_tips")
      .select("*")
      .in("race_id", raceIds);

    if (tipsError) {
      throw new Error(tipsError.message);
    }

    const runnerResultById = new Map<number, any>();

    for (const runner of resultedRunners) {
      runnerResultById.set(Number(runner.id), runner);
    }

    for (const tip of calculatorTips || []) {
      const runner = runnerResultById.get(Number((tip as any).race_runner_id));

      if (!runner) continue;

      const { error: updateError } = await supabase
        .from("smartpunt_calculator_tips")
        .update({
          finishing_position: runner.finishing_position,
          won: runner.won,
          placed: runner.placed,
          settled_at: runner.settled_at || new Date().toISOString(),
          updated_at: new Date().toISOString(),
          status: "settled",
        })
        .eq("id", (tip as any).id);

      if (updateError) {
        throw new Error(updateError.message);
      }
    }

    revalidatePath("/admin/calculator-report");
  } catch (error) {
    console.error("Load calculator report results failed:", error);
  }
}
async function updateCalculatorPredictionResultsForRace(
  raceId: number,
  updates: Array<{
    id: number;
    finishing_position: number | null;
    won: boolean | null;
    placed: boolean | null;
    settled_at: string | null;
  }>,
) {
  const settledAt = new Date().toISOString();

  for (const update of updates) {
    await serviceRolePatch(
      `calculator_predictions?race_id=eq.${raceId}&runner_id=eq.${update.id}&scoring_version=eq.${encodeURIComponent(
        SMARTPUNT_SCORING_VERSION,
      )}`,
      {
        finishing_position: update.finishing_position,
        won: update.won,
        placed: update.placed,
        settled_at: update.settled_at || settledAt,
        updated_at: new Date().toISOString(),
      },
    );
  }
}
async function updatePowerRatingPredictionResultsForRace(
  raceId: number,
  updates: Array<{
    id: number;
    finishing_position: number | null;
    won: boolean | null;
    placed: boolean | null;
    settled_at: string | null;
  }>,
) {
  const settledAt = new Date().toISOString();

  for (const update of updates) {
    await serviceRolePatch(
      `power_rating_predictions?race_id=eq.${raceId}&runner_id=eq.${update.id}`,
      {
        finishing_position: update.finishing_position,
        won: update.won,
        placed: update.placed,
        settled_at: update.settled_at || settledAt,
        updated_at: new Date().toISOString(),
      },
    );
  }
}

async function autoFinaliseMatchingSuggestedTipsForRace(raceId: number) {
  const supabase = await createClient();

  const { data: raceData, error: raceError } = await supabase
    .from("races")
    .select("*")
    .eq("id", raceId)
    .maybeSingle();

  if (raceError || !raceData) {
    throw new Error(raceError?.message || "Race not found for tip settlement.");
  }

  const { data: meetingData, error: meetingError } = await supabase
    .from("meetings")
    .select("*")
    .eq("id", raceData.meeting_id)
    .maybeSingle();

  if (meetingError) {
    throw new Error(meetingError.message);
  }

  const { data: runnerRows, error: runnerError } = await supabase
    .from("race_runners")
    .select("*")
    .eq("race_id", raceId);

  if (runnerError) {
    throw new Error(runnerError.message);
  }

  const activeRunnerRows = (runnerRows || []).filter(
    (runner: any) => !runner.scratched,
  );
  const runnerIds = activeRunnerRows.map((runner: any) => Number(runner.id));
  const horseIds = activeRunnerRows
    .map((runner: any) => Number(runner.horse_id))
    .filter(Boolean);

  const horseMap = new Map<number, any>();
  if (horseIds.length > 0) {
    const { data: horseRows, error: horseError } = await supabase
      .from("horses")
      .select("id, horse_name, normalised_name")
      .in("id", horseIds);

    if (horseError) {
      throw new Error(horseError.message);
    }

    for (const horse of horseRows || []) {
      horseMap.set(Number(horse.id), horse);
    }
  }

  const { data: suggestedTips, error: tipsError } = await supabase
    .from("suggested_tips")
    .select("*")
    .is("settled_at", null);

  if (tipsError) {
    throw new Error(tipsError.message);
  }

  const meetingName = String(meetingData?.meeting_name || "");
  const raceName = String(raceData.race_name || "");
  const raceNumber = Number(raceData.race_number || 0);

  const normalisedMeetingName = normaliseText(meetingName);
  const normalisedRaceName = normaliseText(raceName);
  const raceMarkers = [
    `r${raceNumber}`,
    `race ${raceNumber}`,
    `race${raceNumber}`,
  ].map(normaliseText);

  const updates: Array<{
    id: number;
    meeting_id: number | null;
    race_id: number;
    horse_id: number | null;
    race_runner_id: number;
    finishing_position: number | null;
    successful: boolean | null;
    settled_at: string;
  }> = [];

  for (const tip of suggestedTips || []) {
    const tipType = String(tip.type || "")
      .toLowerCase()
      .trim();
    if (!["win", "place", "each way"].includes(tipType)) continue;

    let matchedRunner: any | null = null;

    if (
      tip.race_runner_id &&
      runnerIds.includes(
        Number(tip.race_runner_id),
      )
    ) {
      matchedRunner =
        activeRunnerRows.find(
          (runner: any) =>
            Number(runner.id) ===
            Number(tip.race_runner_id),
        ) || null;
    }

    /*
     * Self-healing Maverick tip link.
     *
     * If the runner link is missing but the race and horse links remain,
     * recover the exact runner using race_id + horse_id before attempting
     * any text-based matching.
     */
    if (
      !matchedRunner &&
      Number(tip.race_id) === Number(raceId) &&
      tip.horse_id
    ) {
      matchedRunner =
        activeRunnerRows.find(
          (runner: any) =>
            Number(runner.horse_id) ===
            Number(tip.horse_id),
        ) || null;
    }

    /*
     * Final fallback for older orphaned tips whose relationship IDs were
     * cleared when race data was deleted or rebuilt.
     */
    if (!matchedRunner) {
      const tipHorse = normaliseHorseName(
        String(tip.horse || ""),
      );

      const tipRace = normaliseText(
        String(tip.race || ""),
      );

      if (!tipHorse || !tipRace) continue;

      matchedRunner =
        activeRunnerRows.find((runner: any) => {
          const horse = horseMap.get(Number(runner.horse_id));
          const horseName = horse?.normalised_name
            ? String(horse.normalised_name)
            : normaliseHorseName(String(horse?.horse_name || ""));
          return horseName === tipHorse;
        }) || null;

      if (!matchedRunner) continue;

      const raceTextMatchesMeeting =
        !!normalisedMeetingName && tipRace.includes(normalisedMeetingName);
      const raceTextMatchesNumber = raceMarkers.some(
        (marker) => marker && tipRace.includes(marker),
      );
      const raceTextMatchesRaceName =
        !!normalisedRaceName && tipRace.includes(normalisedRaceName);

      if (
        !raceTextMatchesMeeting ||
        (!raceTextMatchesNumber && !raceTextMatchesRaceName)
      ) {
        continue;
      }
    }

    const finishingPosition =
      matchedRunner.finishing_position !== null &&
      matchedRunner.finishing_position !== undefined &&
      !Number.isNaN(Number(matchedRunner.finishing_position))
        ? Number(matchedRunner.finishing_position)
        : null;

    let successful: boolean | null = null;

    if (tipType === "win") {
      successful = finishingPosition === 1;
    } else if (tipType === "place" || tipType === "each way") {
      successful = finishingPosition !== null ? finishingPosition <= 3 : false;
    }

    updates.push({
      id: Number(tip.id),

      meeting_id:
        raceData.meeting_id !== null &&
        raceData.meeting_id !== undefined
          ? Number(raceData.meeting_id)
          : null,

      race_id: Number(raceId),

      horse_id:
        matchedRunner.horse_id !== null &&
        matchedRunner.horse_id !== undefined
          ? Number(matchedRunner.horse_id)
          : null,

      race_runner_id: Number(
        matchedRunner.id,
      ),

      finishing_position: finishingPosition,
      successful,
      settled_at: new Date().toISOString(),
    });
  }

for (const update of updates) {
  const { error } = await supabase
    .from("suggested_tips")
    .update({
      meeting_id: update.meeting_id,
      race_id: update.race_id,
      horse_id: update.horse_id,
      race_runner_id:
        update.race_runner_id,

      finishing_position:
        update.finishing_position,

      successful: update.successful,
      settled_at: update.settled_at,
      updated_at:
        new Date().toISOString(),
    })
    .eq("id", update.id)
    .is("settled_at", null);

  if (error) {
    throw new Error(error.message);
  }
}
}

export async function toggleSubscriberEmailAlertsAction(
  formData: FormData,
): Promise<void> {
  try {
    await requireAdmin();

    const profileId = String(formData.get("profile_id") ?? "").trim();
    const enabled =
      String(formData.get("email_alerts_enabled") ?? "") === "true";

    if (!profileId) {
      console.error("Subscriber alert toggle failed: missing profile_id.");
      return;
    }

    const supabase = await createClient();

    const { error } = await supabase
      .from("profiles")
      .update({
        email_alerts_enabled: enabled,
      })
      .eq("id", profileId);

    if (error) {
      console.error("Subscriber alert toggle failed:", error.message);
      return;
    }

    revalidatePath("/");
  } catch (error) {
    console.error("Subscriber alert toggle crashed:", error);
  }
}

export async function createSubscriberUserAction(
  _: { error: string | null; success: string | null },
  formData: FormData,
) {
  await requireAdmin();

  const fullName = String(formData.get("full_name") ?? "").trim();
  const role = String(formData.get("role") ?? "user").trim();
  const emailInput = String(formData.get("email") ?? "")
    .trim()
    .toLowerCase();
  const usernameInput = String(formData.get("username") ?? "")
    .trim()
    .toLowerCase();
  const password = String(formData.get("password") ?? "").trim();

  if (!fullName || !password) {
    return { error: "Full name and password are required.", success: null };
  }

  if (!["user", "admin", "staff_admin"].includes(role)) {
    return { error: "Invalid role selected.", success: null };
  }

  if (password.length < 6) {
    return { error: "Password must be at least 6 characters.", success: null };
  }

  const isSubscriber = role === "user";

  if (isSubscriber && !emailInput) {
    return { error: "Subscribers must have an email address.", success: null };
  }

  if (!isSubscriber && !usernameInput) {
    return {
      error: "Full Admin and Race Builder users must have a username.",
      success: null,
    };
  }

  const username = usernameInput || null;

  if (username && !/^[a-zA-Z0-9._-]{3,30}$/.test(username)) {
    return {
      error:
        "Username must be 3 to 30 characters and use only letters, numbers, dots, underscores, or hyphens.",
      success: null,
    };
  }

  const authEmail = isSubscriber ? emailInput : `${username}@smartpunt.local`;

  const profileEmail = isSubscriber ? emailInput : authEmail;

  const { supabaseUrl, headers } = getServiceRoleHeaders();

  if (username) {
    const existingUsernameRes = await fetch(
      `${supabaseUrl}/rest/v1/profiles?select=id&username=eq.${encodeURIComponent(username)}`,
      {
        method: "GET",
        headers: {
          ...headers,
          Accept: "application/json",
        },
      },
    );

    const existingUsernameData = await existingUsernameRes.json();

    if (!existingUsernameRes.ok) {
      return {
        error:
          existingUsernameData?.message ||
          existingUsernameData?.msg ||
          "Failed to validate username.",
        success: null,
      };
    }

    if (
      Array.isArray(existingUsernameData) &&
      existingUsernameData.length > 0
    ) {
      return {
        error: "That username is already in use.",
        success: null,
      };
    }
  }

  const createUserRes = await fetch(`${supabaseUrl}/auth/v1/admin/users`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      email: authEmail,
      password,
      email_confirm: true,
      user_metadata: {
        full_name: fullName,
        username: username || null,
        role,
      },
    }),
  });

  const createUserData = await createUserRes.json();

  if (!createUserRes.ok) {
    return {
      error:
        createUserData?.msg ||
        createUserData?.message ||
        "Failed to create auth user.",
      success: null,
    };
  }

  const userId = createUserData?.id || createUserData?.user?.id;

  if (!userId) {
    return {
      error: "Auth user was created but no user ID was returned.",
      success: null,
    };
  }

  const profileRes = await fetch(`${supabaseUrl}/rest/v1/profiles`, {
    method: "POST",
    headers: {
      ...headers,
      Prefer: "resolution=merge-duplicates",
    },
    body: JSON.stringify([
      {
        id: userId,
        email: profileEmail,
        username,
        full_name: fullName,
        role,
        status: "active",
      },
    ]),
  });

  if (!profileRes.ok) {
    const profileErrorText = await profileRes.text();
    return {
      error: `Auth user created, but profile creation failed: ${profileErrorText}`,
      success: null,
    };
  }

  revalidatePath("/");

  const roleLabel =
    role === "admin"
      ? "Full Admin"
      : role === "staff_admin"
        ? "Race Builder"
        : "Subscriber";

  const loginLabel = isSubscriber ? profileEmail : username;

  return {
    error: null,
    success: `${roleLabel} created successfully for ${loginLabel}.`,
  };
}
export async function signInAction(
  _: { error: string | null },
  formData: FormData,
) {
  const startedAt = Date.now();

  console.log("[SmartPunt Login Debug] START");

  const identifier = String(formData.get("identifier") ?? "").trim();
  const password = String(formData.get("password") ?? "").trim();

  if (!identifier || !password) {
    console.log("[SmartPunt Login Debug] MISSING CREDENTIALS", {
      totalDurationMs: Date.now() - startedAt,
    });

    return { error: "Username/email and password are required." };
  }

  console.log("[SmartPunt Login Debug] CREDENTIALS PRESENT", {
    identifierType: identifier.includes("@") ? "email" : "username",
    totalDurationMs: Date.now() - startedAt,
  });

  const clientStartedAt = Date.now();

  const supabase = await createClient();

  console.log("[SmartPunt Login Debug] createClient DONE", {
    durationMs: Date.now() - clientStartedAt,
    totalDurationMs: Date.now() - startedAt,
  });

  let resolvedEmail = identifier.toLowerCase();

  if (!identifier.includes("@")) {
    try {
      const username = identifier.toLowerCase();
      const encodedUsername = encodeURIComponent(username);

      console.log("[SmartPunt Login Debug] username lookup START", {
        totalDurationMs: Date.now() - startedAt,
      });

      const usernameLookupStartedAt = Date.now();

      const profileRows = (await serviceRoleSelect(
        `profiles?select=email&username=eq.${encodedUsername}&limit=1`,
      )) as Array<{ email: string }> | null;

      console.log("[SmartPunt Login Debug] username lookup DONE", {
        durationMs: Date.now() - usernameLookupStartedAt,
        totalDurationMs: Date.now() - startedAt,
        foundProfile: Boolean(profileRows?.[0]?.email),
      });

      const profile = profileRows?.[0] || null;

      if (!profile?.email) {
        return { error: "Username not found." };
      }

      resolvedEmail = String(profile.email).toLowerCase();
    } catch (error) {
      console.error("[SmartPunt Login Debug] username lookup FAILED", {
        totalDurationMs: Date.now() - startedAt,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });

      return {
        error:
          error instanceof Error
            ? error.message
            : "Failed to look up username.",
      };
    }
  }

  console.log("[SmartPunt Login Debug] signInWithPassword START", {
    totalDurationMs: Date.now() - startedAt,
  });

  const authStartedAt = Date.now();

  const { error } = await supabase.auth.signInWithPassword({
    email: resolvedEmail,
    password,
  });

  console.log("[SmartPunt Login Debug] signInWithPassword DONE", {
    durationMs: Date.now() - authStartedAt,
    totalDurationMs: Date.now() - startedAt,
    hasError: Boolean(error),
    errorMessage: error?.message ?? null,
  });

  if (error) {
    return { error: error.message };
  }

  console.log("[SmartPunt Login Debug] cookie write START", {
    totalDurationMs: Date.now() - startedAt,
  });

  const cookieStartedAt = Date.now();

  const { cookies } = await import("next/headers");

  (await cookies()).set("smartpunt_play_intro", "true", {
    path: "/",
    maxAge: 60,
    httpOnly: false,
    sameSite: "lax",
  });

  console.log("[SmartPunt Login Debug] cookie write DONE", {
    durationMs: Date.now() - cookieStartedAt,
    totalDurationMs: Date.now() - startedAt,
  });

  console.log("[SmartPunt Login Debug] revalidatePath START", {
    totalDurationMs: Date.now() - startedAt,
  });

  const revalidateStartedAt = Date.now();

  revalidatePath("/", "layout");

  console.log("[SmartPunt Login Debug] revalidatePath DONE", {
    durationMs: Date.now() - revalidateStartedAt,
    totalDurationMs: Date.now() - startedAt,
  });

  console.log("[SmartPunt Login Debug] COMPLETE", {
    totalDurationMs: Date.now() - startedAt,
  });

  return { error: null };
}

/*
 * SMARTPUNT APPROVED LIVE SNAPSHOT REFRESH
 *
 * Released Calculator predictions are normally frozen.
 *
 * A refresh is permitted only when:
 * - the race still exists;
 * - the race is still published/open;
 * - the meeting has already been released to subscribers; and
 * - the race has not started being resulted.
 *
 * This helper is intended only for legitimate pre-race
 * changes such as scratchings and track-condition updates.
 *
 * Same-day racing results are already excluded from the
 * scoring history by the race-day integrity rule in
 * calculator/scoring.ts.
 */

async function assertManualMaintenanceClear(
  raceId: number | null,
  meetingId: number | null,
) {
  const result = await serviceRoleFetch(
    "rpc/smartpunt_check_manual_maintenance",
    {
      method: "POST",
      body: JSON.stringify({
        p_race_id: raceId,
        p_meeting_id: meetingId,
      }),
    },
  );

  if (
    !result ||
    result.status !== "CHECKED" ||
    result.race_id !== raceId ||
    result.meeting_id !== meetingId ||
    typeof result.pending_maintenance !== "boolean" ||
    result.database_writes !== 0 ||
    result.calculator_recalculations !== 0
  ) {
    throw new Error(
      "SmartPunt could not verify the current maintenance state. No manual changes have been saved.",
    );
  }

  if (result.pending_maintenance) {
    throw new Error(
      "SmartPunt has outstanding automatic or manual maintenance for this race or meeting. Please resolve the maintenance before making further changes.",
    );
  }
}

async function refreshReleasedCalculatorSnapshotForRace(
  raceId: number,
) {
  const supabase = await createClient();

  const { data: race, error: raceError } =
    await supabase
      .from("races")
      .select(
        `
          id,
          meeting_id,
          status,
          meetings!inner (
            id,
            calculator_released_at
          )
        `,
      )
      .eq("id", Number(raceId))
      .maybeSingle();

  if (raceError) {
    throw new Error(raceError.message);
  }

  if (!race) {
    return {
      refreshed: false,
      reason: "race_not_found",
    };
  }

  if (
    String(race.status || "")
      .trim()
      .toLowerCase() !== "published"
  ) {
    return {
      refreshed: false,
      reason: "race_not_open",
    };
  }

  const linkedMeeting = Array.isArray(
    (race as any).meetings,
  )
    ? (race as any).meetings[0]
    : (race as any).meetings;

  if (!linkedMeeting?.calculator_released_at) {
    return {
      refreshed: false,
      reason: "meeting_not_released",
    };
  }

  const {
    data: resultedRunner,
    error: resultedRunnerError,
  } = await supabase
    .from("race_runners")
    .select("id")
    .eq("race_id", Number(raceId))
    .not("finishing_position", "is", null)
    .limit(1)
    .maybeSingle();

  if (resultedRunnerError) {
    throw new Error(
      resultedRunnerError.message,
    );
  }

  if (resultedRunner) {
    return {
      refreshed: false,
      reason: "race_result_started",
    };
  }

  await saveCalculatorPredictionsForRace(
    Number(raceId),
    {
      writeReason: "approved_live_refresh",
      excludeScratched: true,
    },
  );

  return {
    refreshed: true,
    reason: "approved_pre_race_change",
  };
}

export async function updateMeetingConditionAction(formData: FormData) {
  const profile = await requireRacingAdmin();

  const meetingId = Number(
    formData.get("meeting_id"),
  );

  const condition = String(
    formData.get("track_condition") || "",
  ).trim();

  if (!meetingId) {
    return {
      success: false,
      error: "Missing meeting ID",
    };
  }

  const supabase = await createClient();

  /*
   * Load the existing meeting first so we only rebuild
   * Calculator snapshots when the track condition has
   * genuinely changed.
   */
  const {
    data: existingMeeting,
    error: existingMeetingError,
  } = await supabase
    .from("meetings")
    .select(
      "id, meeting_date, track_condition, calculator_released_at, abandoned_at",
    )
    .eq("id", meetingId)
    .maybeSingle();

  if (existingMeetingError) {
    return {
      success: false,
      error: existingMeetingError.message,
    };
  }

  if (!existingMeeting) {
    return {
      success: false,
      error: "Meeting could not be found.",
    };
  }

  const previousCondition = String(
    existingMeeting.track_condition || "",
  ).trim();

  const nextCondition = condition;

  const conditionChanged =
    previousCondition !== nextCondition;

  if (!conditionChanged) {
    return {
      success: true,
      error: null,
    };
  }

  if (
    !Number.isSafeInteger(meetingId) ||
    meetingId <= 0 ||
    !["Good", "Soft", "Heavy", "Synthetic"].includes(
      nextCondition,
    )
  ) {
    return {
      success: false,
      error: "Invalid meeting or track condition.",
    };
  }

  if (existingMeeting.abandoned_at) {
    return {
      success: false,
      error: "This meeting has been abandoned.",
    };
  }

  const todayPerth = new Intl.DateTimeFormat(
    "sv-SE",
    {
      timeZone: "Australia/Perth",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    },
  ).format(new Date());

  const meetingDate = String(
    existingMeeting.meeting_date,
  );

  if (meetingDate < todayPerth) {
    return {
      success: false,
      error:
        "Historical meeting conditions cannot be changed through live maintenance.",
    };
  }

  let conditionApplied = false;
  let conditionRequestSubmitted = false;

  try {
    await assertManualMaintenanceClear(
      null,
      meetingId,
    );

    /*
     * Future unreleased meetings do not require
     * live prediction maintenance.
     */
    if (meetingDate > todayPerth) {
      if (existingMeeting.calculator_released_at) {
        throw new Error(
          "Released future meetings require administrator review.",
        );
      }

      const { data: updatedMeeting, error } =
        await supabase
          .from("meetings")
          .update({
            track_condition: nextCondition,
            updated_at: new Date().toISOString(),
          })
          .eq("id", meetingId)
          .is("calculator_released_at", null)
          .is("abandoned_at", null)
          .eq("meeting_date", meetingDate)
          .filter(
            "track_condition",
            existingMeeting.track_condition == null
              ? "is"
              : "eq",
            existingMeeting.track_condition ?? null,
          )
          .select("id")
          .maybeSingle();

      if (error || !updatedMeeting) {
        throw new Error(
          error?.message ||
            "The meeting changed before the condition could be saved.",
        );
      }

      conditionApplied = true;
    } else {
      /*
       * Today's meetings must use protected
       * transactional maintenance.
       */
      if (
        process.env
          .SMARTPUNT_V1_MANUAL_MAINTENANCE_EXECUTION
          !== "enabled"
      ) {
        throw new Error(
          "Protected manual maintenance is disabled.",
        );
      }

      if (!profile?.id) {
        throw new Error(
          "Authenticated administrator is required.",
        );
      }

      if (
        existingMeeting.calculator_released_at &&
        (
          !process.env.SMARTPUNT_V1_AUTOMATION_SECRET ||
          process.env.SMARTPUNT_V1_AUTOMATION_SECRET.length < 32
        )
      ) {
        throw new Error(
          "Maintenance calculation configuration is missing.",
        );
      }

      const { data: meetingRaces, error: racesError } =
        await supabase
          .from("races")
          .select("id, race_number")
          .eq("meeting_id", meetingId)
          .order("id", { ascending: true });

      if (
        racesError ||
        !meetingRaces ||
        meetingRaces.length === 0
      ) {
        throw new Error(
          racesError?.message ||
            "Meeting races could not be verified.",
        );
      }

      const meetingMaps = await serviceRoleSelect(
        `pf_meeting_map?select=pf_meeting_id` +
          `&smartpunt_meeting_id=eq.${meetingId}` +
          `&limit=2`,
      );

      if (
        !Array.isArray(meetingMaps) ||
        meetingMaps.length !== 1
      ) {
        throw new Error(
          "Protected condition changes require a verified meeting mapping.",
        );
      }

      const pfMeetingId =
        meetingMaps[0].pf_meeting_id;

      const scheduleInputs = new Map<
        number,
        Parameters<
          typeof resolvePuntingFormRaceSchedule
        >[0]
      >();

      const raceSchedules: {
        race_id: number;
        scheduled_start: string;
      }[] = [];

      /*
       * Verify every race against the V2 schedule,
       * including races that have already started.
       */
      for (const race of meetingRaces) {
        const raceId = Number(race.id);

        if (
          !Number.isSafeInteger(raceId) ||
          raceId <= 0
        ) {
          throw new Error(
            "Invalid meeting race identity.",
          );
        }

        const raceMaps = await serviceRoleSelect(
          `pf_race_map?select=pf_race_id,pf_meeting_id` +
            `&smartpunt_race_id=eq.${raceId}` +
            `&limit=2`,
        );

        if (
          !Array.isArray(raceMaps) ||
          raceMaps.length !== 1 ||
          String(raceMaps[0].pf_meeting_id) !==
            String(pfMeetingId)
        ) {
          throw new Error(
            `Provider mapping could not be verified for R${race.race_number}.`,
          );
        }

        const scheduleInput = {
          raceId,
          meetingDate,
          raceNumber: Number(race.race_number),
          pfMeetingId,
          pfRaceId: raceMaps[0].pf_race_id,
        };

        const schedule =
          await resolvePuntingFormRaceSchedule(
            scheduleInput,
          );

        if (
          (
            schedule.status !== "BEFORE_START" &&
            schedule.status !== "START_TIME_PASSED"
          ) ||
          !schedule.scheduledStartUtc ||
          !Number.isFinite(
            Date.parse(schedule.scheduledStartUtc),
          )
        ) {
          throw new Error(
            `Scheduled start could not be verified for R${race.race_number}.`,
          );
        }

        scheduleInputs.set(
          raceId,
          scheduleInput,
        );

        raceSchedules.push({
          race_id: raceId,
          scheduled_start:
            schedule.scheduledStartUtc,
        });
      }

      if (
        scheduleInputs.size !== meetingRaces.length ||
        raceSchedules.length !== meetingRaces.length
      ) {
        throw new Error(
          "Meeting schedule coverage did not reconcile.",
        );
      }

      /*
       * Recheck schedules before submitting the
       * transactional condition update.
       */
      for (const raceSchedule of raceSchedules) {
        const scheduleInput = scheduleInputs.get(
          raceSchedule.race_id,
        );

        if (!scheduleInput) {
          throw new Error(
            "Race schedule input is missing.",
          );
        }

        const finalSchedule =
          await resolvePuntingFormRaceSchedule(
            scheduleInput,
          );

        if (
          (
            finalSchedule.status !== "BEFORE_START" &&
            finalSchedule.status !== "START_TIME_PASSED"
          ) ||
          finalSchedule.scheduledStartUtc !==
            raceSchedule.scheduled_start
        ) {
          throw new Error(
            "A race schedule changed during condition preparation.",
          );
        }
      }

      conditionRequestSubmitted = true;

      const result = await serviceRoleFetch(
        "rpc/smartpunt_apply_manual_condition_change",
        {
          method: "POST",
          body: JSON.stringify({
            p_meeting_id: meetingId,
            p_expected_condition:
              existingMeeting.track_condition ?? null,
            p_new_condition: nextCondition,
            p_requested_by: profile.id,
            p_race_schedules: raceSchedules,
          }),
        },
      );

      if (
        result?.status === "NO_CHANGE" &&
        Number(result.meeting_id) === meetingId &&
        result.audit_records === 0 &&
        result.refresh_count === 0 &&
        result.database_writes === 0 &&
        result.calculator_recalculations === 0
      ) {
        return {
          success: true,
          error: null,
        };
      }

      if (
        !result ||
        result.status !== "APPLIED" ||
        Number(result.meeting_id) !== meetingId ||
        result.previous_condition !==
          existingMeeting.track_condition ||
        result.new_condition !== nextCondition ||
        result.audit_records !== meetingRaces.length ||
        result.calculator_recalculations !== 0 ||
        !Number.isSafeInteger(result.refresh_count) ||
        result.refresh_count < 0 ||
        !Number.isSafeInteger(result.protected_count) ||
        result.protected_count < 0 ||
        result.refresh_count + result.protected_count >
          meetingRaces.length ||
        !Array.isArray(result.refresh_races) ||
        result.refresh_races.length !==
          result.refresh_count ||
        !Array.isArray(result.protected_races) ||
        result.protected_races.length !==
          result.protected_count
      ) {
        throw new Error(
          "Condition update response did not reconcile.",
        );
      }

      conditionApplied = true;

      const protectedRaceIds = new Set<number>();

      for (const protectedRaceId of result.protected_races) {
        const raceId = Number(protectedRaceId);

        if (
          !scheduleInputs.has(raceId) ||
          protectedRaceIds.has(raceId)
        ) {
          throw new Error(
            "Protected race identities did not reconcile.",
          );
        }

        protectedRaceIds.add(raceId);
      }

      const refreshRaceIds = new Set<number>();
      const refreshAuditIds = new Set<number>();

      const refreshJobs: {
        raceId: number;
        auditId: number;
        scheduledStart: string;
        scheduleInput: Parameters<
          typeof resolvePuntingFormRaceSchedule
        >[0];
      }[] = [];

      /*
       * Validate every refresh obligation before
       * recalculating any predictions.
       */
      for (const refresh of result.refresh_races) {
        const raceId = Number(refresh.race_id);
        const auditId = Number(refresh.audit_id);

        const scheduleInput =
          scheduleInputs.get(raceId);

        const raceSchedule = raceSchedules.find(
          (item) => item.race_id === raceId,
        );

        if (
          !Number.isSafeInteger(raceId) ||
          !Number.isSafeInteger(auditId) ||
          auditId <= 0 ||
          !scheduleInput ||
          !raceSchedule ||
          protectedRaceIds.has(raceId) ||
          refreshRaceIds.has(raceId) ||
          refreshAuditIds.has(auditId) ||
          Date.parse(refresh.scheduled_start) !==
            Date.parse(raceSchedule.scheduled_start)
        ) {
          throw new Error(
            "Condition refresh identities did not reconcile.",
          );
        }

        refreshRaceIds.add(raceId);
        refreshAuditIds.add(auditId);

        refreshJobs.push({
          raceId,
          auditId,
          scheduledStart:
            raceSchedule.scheduled_start,
          scheduleInput,
        });
      }

      /*
       * Refresh the earliest upcoming races first.
       */
      refreshJobs.sort(
        (a, b) =>
          Date.parse(a.scheduledStart) -
          Date.parse(b.scheduledStart),
      );

      const failedRaces: number[] = [];

      for (const job of refreshJobs) {
        try {
          await refreshProtectedManualMaintenance(
            job.raceId,
            job.auditId,
            job.scheduleInput,
            job.scheduledStart,
          );
        } catch (refreshError) {
          failedRaces.push(job.raceId);

          console.error(
            "[SmartPunt Condition Refresh Failed]",
            {
              meetingId,
              raceId: job.raceId,
              auditId: job.auditId,
              error: refreshError,
            },
          );
        }
      }

      if (failedRaces.length > 0) {
        throw new Error(
          `${failedRaces.length} race refresh(es) require reconciliation. ` +
            `Race IDs: ${failedRaces.join(", ")}.`,
        );
      }

      console.info(
        "[SmartPunt Protected Condition Change]",
        {
          meetingId,
          previousCondition,
          nextCondition,
          protectedRaces: result.protected_count,
          refreshedRaces: result.refresh_count,
          auditRecords: result.audit_records,
        },
      );
    }
  } catch (conditionError) {
    console.error(
      "[SmartPunt Condition Maintenance]",
      {
        meetingId,
        previousCondition,
        nextCondition,
        conditionApplied,
        conditionRequestSubmitted,
        error: conditionError,
      },
    );

    if (
      conditionApplied ||
      conditionRequestSubmitted
    ) {
      revalidatePath("/current-races");
      revalidatePath("/race-archive");
      revalidatePath("/admin/calculator");
      revalidatePath("/subscriber-dashboard");
      revalidatePath(
        "/smartpunt-calculator-live-picks",
      );
      revalidatePath(
        "/admin/power-rating-race-card",
      );
    }

    const message =
      conditionError instanceof Error
        ? conditionError.message
        : "Unknown condition maintenance error.";

    return {
      success: false,
      error: conditionApplied
        ? `Track condition was saved, but maintenance requires review. ${message}`
        : conditionRequestSubmitted
          ? `Condition update could not be confirmed. Check the meeting and maintenance audit before retrying. ${message}`
          : message,
    };
  }
  /*
   * SmartPunt in-app notification.
   *
   * Only notify subscribers when:
   * - the track condition genuinely changed;
   * - Race Day has already been released;
   * - the database update succeeded;
   * - any required live Calculator refresh above
   *   also completed successfully.
   *
   * Notification failure must never fail the
   * underlying track-condition update.
   */
  if (
    conditionChanged &&
    existingMeeting.calculator_released_at
  ) {
    createSubscriberInAppNotifications({
      type: "conditions_changed",
      title: "Track Conditions Changed",
      message:
        previousCondition && nextCondition
          ? `Track conditions have changed from ${previousCondition} to ${nextCondition}.`
          : nextCondition
            ? `Track conditions are now ${nextCondition}.`
            : "Track conditions have been updated.",
      link: "/smartpunt-calculator-live-picks",
      meetingId,
    })
      .then((notificationResult) => {
        console.log(
          "Track-condition subscriber notifications created:",
          {
            meetingId,
            previousCondition,
            nextCondition,
            created:
              notificationResult.created,
          },
        );
      })
      .catch((notificationError) => {
        console.error(
          "Track-condition in-app notification failed:",
          {
            meetingId,
            previousCondition,
            nextCondition,
            error:
              notificationError instanceof Error
                ? notificationError.message
                : notificationError,
          },
        );
      });
  }

  revalidatePath("/current-races");
  revalidatePath("/admin/calculator");
  revalidatePath("/subscriber-dashboard");
  revalidatePath(
    "/smartpunt-calculator-live-picks",
  );
  revalidatePath(
    "/admin/power-rating-race-card",
  );

  return {
    success: true,
    error: null,
  };
}
/*
 * TEMPORARY ADMIN TEST ACTION
 *
 * Re-runs today's genuine Vault matching/notification workflow so
 * Vault Intelligence snapshots can be generated for meetings that
 * were already released before the intelligence worker was deployed.
 *
 * This does NOT restart Race Day, regenerate Calculator predictions,
 * change calculator_released_at or alter settlement.
 *
 * Remove after Vault Intelligence has been verified.
 */
export async function reprocessVaultTodayAction() {
  const profile = await getCurrentProfile();

  if (
    !profile ||
    (profile.role !== "admin" &&
      profile.role !== "staff_admin")
  ) {
    return {
      success: false,
      error: "Admin access required.",
    };
  }

  try {
    const perthToday = new Intl.DateTimeFormat(
      "en-CA",
      {
        timeZone: "Australia/Perth",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      },
    ).format(new Date());

    const result =
      await processVaultMatchesTodayNotifications({
        meetingDate: perthToday,
      });

    return {
      success: true,
      result,
    };
  } catch (error) {
    console.error(
      "Manual Vault reprocess failed:",
      error,
    );

    return {
      success: false,
      error:
        error instanceof Error
          ? error.message
          : "Vault reprocessing failed.",
    };
  }
}

export async function startRaceDayAction(
  formData: FormData,
): Promise<ActionResult> {
  try {
    await requireRacingAdmin();

    const meetingId = Number(
      formData.get("meeting_id"),
    );

    if (!meetingId) {
      return {
        success: false,
        error: "Meeting is required.",
      };
    }

    const supabase = await createClient();

    const { data: meeting, error: meetingError } =
      await supabase
        .from("meetings")
        .select(
          "id, meeting_name, meeting_date, track_condition, calculator_released_at",
        )
        .eq("id", meetingId)
        .maybeSingle();

    if (meetingError) {
      return {
        success: false,
        error: meetingError.message,
      };
    }

    if (!meeting) {
      return {
        success: false,
        error: "Meeting could not be found.",
      };
    }

    if (meeting.calculator_released_at) {
      return {
        success: false,
        error: `${meeting.meeting_name} has already been released.`,
      };
    }

    if (
      !String(
        meeting.track_condition || "",
      ).trim()
    ) {
      return {
        success: false,
        error: `Set the track condition for ${meeting.meeting_name} before starting race day.`,
      };
    }

    const { data: races, error: racesError } =
      await supabase
        .from("races")
        .select(
          "id, meeting_id, race_number, race_name, status, place_terms",
        )
        .eq("meeting_id", meetingId)
        .eq("status", "published")
        .order("race_number", {
          ascending: true,
        });

    if (racesError) {
      return {
        success: false,
        error: racesError.message,
      };
    }

    if (!races?.length) {
      return {
        success: false,
        error: `No published races were found for ${meeting.meeting_name}.`,
      };
    }

    const invalidPlaceTerms = races.filter(
      (race) =>
        !["win_only", "top_2", "top_3"].includes(
          String(race.place_terms || ""),
        ),
    );

    if (invalidPlaceTerms.length > 0) {
      return {
        success: false,
        error: `Check place terms for ${meeting.meeting_name}: ${invalidPlaceTerms
          .map((race) => `R${race.race_number}`)
          .join(", ")}.`,
      };
    }

    const raceIds = races
      .map((race) => Number(race.id))
      .filter(Boolean);

    const { data: runners, error: runnersError } =
      await supabase
        .from("race_runners")
        .select("id, race_id, scratched")
        .in("race_id", raceIds);

    if (runnersError) {
      return {
        success: false,
        error: runnersError.message,
      };
    }

    const racesWithoutActiveRunners =
      races.filter((race) => {
        const activeRunnerCount = (
          runners || []
        ).filter(
          (runner) =>
            Number(runner.race_id) ===
              Number(race.id) &&
            runner.scratched !== true,
        ).length;

        return activeRunnerCount === 0;
      });

    if (racesWithoutActiveRunners.length > 0) {
      return {
        success: false,
        error: `No active runners remain in ${meeting.meeting_name}: ${racesWithoutActiveRunners
          .map((race) => `R${race.race_number}`)
          .join(", ")}.`,
      };
    }
/*
 * SMARTPUNT RELEASE SNAPSHOT
 *
 * Start Race Day is the point at which the Calculator
 * becomes subscriber-facing.
 *
 * Create the authoritative prediction for every
 * published race BEFORE the meeting is marked as
 * released.
 *
 * These calculations already obey the SmartPunt
 * race-day integrity rule in scoring.ts, so results
 * from the same meeting date cannot leak into them.
 */
for (const race of races) {
  try {
    await saveCalculatorPredictionsForRace(
      Number(race.id),
      {
        writeReason: "race_day_release",
        excludeScratched: true,
      },
    );
  } catch (snapshotError) {
    console.error(
      "Calculator release snapshot failed:",
      {
        meetingId,
        raceId: Number(race.id),
        error: snapshotError,
      },
    );

    return {
      success: false,
      error:
        `SmartPunt could not create the Calculator release snapshot for ` +
        `${meeting.meeting_name} R${race.race_number}. ` +
        `The meeting has not been released.`,
    };
  }
}
    const releasedAt = new Date().toISOString();

    const { error: releaseError } =
      await supabase
        .from("meetings")
        .update({
          calculator_released_at: releasedAt,
          updated_at: releasedAt,
        })
        .eq("id", meetingId)
        .is("calculator_released_at", null);

    if (releaseError) {
      return {
        success: false,
        error: releaseError.message,
      };
    }

    /*
     * SMARTPUNT IN-APP NOTIFICATION
     *
     * The meeting is now genuinely released.
     *
     * Only now do we create the subscriber notification.
     * Notification delivery is non-critical: if it fails,
     * Race Day remains successfully started and the Calculator
     * release is not rolled back.
     */
    try {
      const notificationResult =
        await createSubscriberInAppNotifications({
          type: "race_day_started",

          title: "Race Day is live",

          message:
            `${meeting.meeting_name} is now live in SmartPunt. ` +
            `Today's race intelligence is ready.`,

          link:
            "/smartpunt-calculator-live-picks",

          meetingId,
        });

      console.log(
        "Race Day subscriber notifications created:",
        {
          meetingId,
          meetingName:
            meeting.meeting_name,
          created:
            notificationResult.created,
        },
      );
    } catch (notificationError) {
      console.error(
        "Race Day in-app notification failed:",
        {
          meetingId,
          meetingName:
            meeting.meeting_name,
          error: notificationError,
        },
      );
    }

    /*
     * SMARTPUNT VAULT MATCHES TODAY
     *
     * Race Day has already been successfully released.
     *
     * Process today's Vault matches from the admin side
     * so subscribers do not need to open the Dashboard
     * before their Vault matches are discovered.
     *
     * IMPORTANT:
     * - this does not recalculate the Calculator;
     * - this does not run from subscriber page loads;
     * - only subscribers with genuine Vault matches
     *   receive a Vault notification;
     * - the subscriber's Vault notification preference
     *   is respected;
     * - only one daily Vault summary is maintained;
     * - failure here must never undo Race Day release.
     */
    try {
      const vaultNotificationResult =
        await processVaultMatchesTodayNotifications({
          meetingDate:
            String(meeting.meeting_date),
        });

      console.log(
        "Race Day Vault processing completed:",
        {
          meetingId,
          meetingName:
            meeting.meeting_name,
          meetingDate:
            meeting.meeting_date,
          matchedUsers:
            vaultNotificationResult.matchedUsers,
          storedMatches:
            vaultNotificationResult.storedMatches,
          createdNotifications:
            vaultNotificationResult.createdNotifications,
          updatedNotifications:
            vaultNotificationResult.updatedNotifications,
        },
      );
    } catch (vaultNotificationError) {
      console.error(
        "Race Day Vault processing failed:",
        {
          meetingId,
          meetingName:
            meeting.meeting_name,
          meetingDate:
            meeting.meeting_date,
          error:
            vaultNotificationError,
        },
      );
    }

    revalidatePath("/");
    revalidatePath("/current-races");
    revalidatePath("/admin/calculator");
    revalidatePath("/subscriber-dashboard");
    revalidatePath(
      "/smartpunt-calculator-live-picks",
    );
    revalidatePath(
      "/admin/power-rating-race-card",
    );

    return {
      success: true,
      error: null,
      meeting,
    };
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error
          ? error.message
          : "Failed to start race day.",
    };
  }
}
export async function signOutAction() {
  const supabase = await createClient();
  await supabase.auth.signOut();
  revalidatePath("/", "layout");
}

export async function markTipActiveAction(formData: FormData): Promise<void> {
  const profile = await getCurrentProfile();
  if (!profile) throw new Error("Unauthorized");

  const tipId = Number(formData.get("tip_id"));
  const supabase = await createClient();

  const { error } = await supabase.from("user_active_tips").upsert(
    {
      user_id: profile.id,
      tip_id: tipId,
    },
    { onConflict: "user_id,tip_id" },
  );

  if (error) throw new Error(error.message);

  revalidatePath("/");
  revalidatePath("/my-resulted-tips");
}

export async function removeTipActiveAction(formData: FormData): Promise<void> {
  const profile = await getCurrentProfile();
  if (!profile) throw new Error("Unauthorized");

  const tipId = Number(formData.get("tip_id"));
  const supabase = await createClient();

  const { error } = await supabase
    .from("user_active_tips")
    .delete()
    .eq("user_id", profile.id)
    .eq("tip_id", tipId);

  if (error) throw new Error(error.message);

  revalidatePath("/");
  revalidatePath("/my-resulted-tips");
}

export async function upsertSuggestedTip(
  formData: FormData,
): Promise<void> {
  const profile = await requireAdmin();

  const id = String(formData.get("id") ?? "").trim();
  const isNew = !id;

  const sendNotification =
    String(formData.get("send_notification") ?? "") === "true";

  const raceDate = String(
    formData.get("race_date") ?? "",
  ).trim();

  const raceTime = String(
    formData.get("race_time") ?? "",
  ).trim();

  const raceTimezone = String(
    formData.get("race_timezone") ?? "Australia/Perth",
  ).trim();

  const raceStartAt = zonedDateTimeToUtcIso(
    raceDate,
    raceTime,
    raceTimezone,
  );

  const meetingIdRaw = String(
    formData.get("meeting_id") ?? "",
  ).trim();

  const raceIdRaw = String(
    formData.get("race_id") ?? "",
  ).trim();

  const horseIdRaw = String(
    formData.get("horse_id") ?? "",
  ).trim();

  const raceRunnerIdRaw = String(
    formData.get("race_runner_id") ?? "",
  ).trim();

  const finishingPositionRaw = String(
    formData.get("finishing_position") ?? "",
  ).trim();

  const successfulRaw = String(
    formData.get("successful") ?? "",
  ).trim();

  const tipTypeRaw = String(
    formData.get("type") ?? "Win",
  ).trim();

  const normalisedTipType = tipTypeRaw
    .toLowerCase()
    .replace(/[_-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  let tipType: "Win" | "Place" | "Each Way";

  if (normalisedTipType === "win") {
    tipType = "Win";
  } else if (normalisedTipType === "place") {
    tipType = "Place";
  } else if (
    normalisedTipType === "each way" ||
    normalisedTipType === "eachway"
  ) {
    tipType = "Each Way";
  } else {
    throw new Error(
      "The Maverick tip type must be Win, Place, or Each Way.",
    );
  }

  const winOddsRaw = String(
    formData.get("win_odds") ?? "",
  ).trim();

  const placeOddsRaw = String(
    formData.get("place_odds") ?? "",
  ).trim();

  const winOdds = winOddsRaw
    ? Number(winOddsRaw)
    : null;

  const placeOdds = placeOddsRaw
    ? Number(placeOddsRaw)
    : null;

  if (
    (tipType === "Win" || tipType === "Each Way") &&
    (
      winOdds === null ||
      !Number.isFinite(winOdds) ||
      winOdds <= 1
    )
  ) {
    throw new Error(
      `Valid win odds greater than 1.00 are required for a ${tipType} tip.`,
    );
  }

  if (
    (tipType === "Place" || tipType === "Each Way") &&
    (
      placeOdds === null ||
      !Number.isFinite(placeOdds) ||
      placeOdds <= 1
    )
  ) {
    throw new Error(
      `Valid place odds greater than 1.00 are required for a ${tipType} tip.`,
    );
  }

  const successful =
    successfulRaw === "true"
      ? true
      : successfulRaw === "false"
        ? false
        : null;

  const meetingId = meetingIdRaw
    ? Number(meetingIdRaw)
    : null;

  const raceId = raceIdRaw
    ? Number(raceIdRaw)
    : null;

  const horseId = horseIdRaw
    ? Number(horseIdRaw)
    : null;

  const raceRunnerId = raceRunnerIdRaw
    ? Number(raceRunnerIdRaw)
    : null;

  if (
    !meetingId ||
    !raceId ||
    !horseId ||
    !raceRunnerId
  ) {
    throw new Error(
      "A The Maverick tip must be linked to a published meeting, race, and runner.",
    );
  }

  const supabase = await createClient();

  const { data: linkedRunner, error: linkedRunnerError } =
    await supabase
      .from("race_runners")
      .select(`
        id,
        race_id,
        horse_id,
        races!inner (
          id,
          meeting_id
        )
      `)
      .eq("id", raceRunnerId)
      .eq("race_id", raceId)
      .eq("horse_id", horseId)
      .eq("races.meeting_id", meetingId)
      .maybeSingle();

  if (linkedRunnerError) {
    throw new Error(linkedRunnerError.message);
  }

  if (!linkedRunner) {
    throw new Error(
      "The selected runner does not match the selected meeting, race, and horse. Refresh the page and try again.",
    );
  }

  const payload = {
    meeting_id: meetingId,
    race_id: raceId,
    horse_id: horseId,
    race_runner_id: raceRunnerId,

    race: String(
      formData.get("race") ?? "",
    ),

    horse: String(
      formData.get("horse") ?? "",
    ),

    type: tipType,

    win_odds:
      tipType === "Win" || tipType === "Each Way"
        ? Number(winOdds!.toFixed(2))
        : null,

    place_odds:
      tipType === "Place" || tipType === "Each Way"
        ? Number(placeOdds!.toFixed(2))
        : null,

    confidence: String(
      formData.get("confidence") ?? "High",
    ),

    note: String(
      formData.get("note") ?? "",
    ),

    tip_angle: String(
      formData.get("tip_angle") ?? "",
    ),

    commentary: String(
      formData.get("commentary") ?? "",
    ),

    result_comment: String(
      formData.get("result_comment") ?? "",
    ),

    race_start_at: raceStartAt,
    race_timezone: raceTimezone,

    finishing_position: finishingPositionRaw
      ? Number(finishingPositionRaw)
      : null,

    successful,

    settled_at:
      typeof successful === "boolean"
        ? new Date().toISOString()
        : null,

    created_by: profile.id,
    updated_at: new Date().toISOString(),
  };

  if (id) {
    const { error } = await supabase
      .from("suggested_tips")
      .update(payload)
      .eq("id", Number(id));

    if (error) {
      throw new Error(error.message);
    }
  } else {
    const {
      data: existingActiveTip,
      error: existingActiveTipError,
    } = await supabase
      .from("suggested_tips")
      .select("id")
      .eq("race_runner_id", raceRunnerId)
      .eq("type", tipType)
      .is("settled_at", null)
      .limit(1)
      .maybeSingle();

    if (existingActiveTipError) {
      throw new Error(
        existingActiveTipError.message,
      );
    }

    if (existingActiveTip) {
      console.warn(
        "Duplicate Maverick tip publish prevented:",
        {
          existingTipId:
            Number(existingActiveTip.id),
          raceId,
          raceRunnerId,
          horseId,
          tipType,
          createdBy: profile.id,
        },
      );
    } else {
      const { data, error } = await supabase
        .from("suggested_tips")
        .insert(payload)
        .select()
        .single();

      if (error) {
        if (error.code === "23505") {
          console.warn(
            "Duplicate Maverick tip insert prevented by database:",
            {
              raceId,
              raceRunnerId,
              horseId,
              tipType,
              createdBy: profile.id,
            },
          );
        } else {
          throw new Error(error.message);
        }
      }

      if (isNew && data) {
        /*
         * EXISTING EMAIL NOTIFICATION
         *
         * Email remains controlled by the existing
         * admin "send notification" option.
         *
         * Turning that admin option off must NOT stop
         * SmartPunt in-app notifications.
         */
        if (sendNotification) {
          sendSuggestedTipNotifications({
            race:
              data.race || payload.race,
            horse:
              data.horse || payload.horse,
            type:
              data.type || payload.type,
            confidence:
              data.confidence ||
              payload.confidence,
            note:
              data.note || payload.note,
            tipAngle:
              data.tip_angle ||
              payload.tip_angle,
            commentary:
              data.commentary ||
              payload.commentary,
          }).catch(
            (notificationError) => {
              console.error(
                "Suggested tip notification failed:",
                notificationError,
              );
            },
          );
        }

        /*
         * SMARTPUNT IN-APP NOTIFICATION
         *
         * This is deliberately independent of the
         * existing admin email-notification control.
         *
         * Every genuinely new Maverick tip reaches
         * this helper.
         *
         * Subscriber preferences are then respected
         * inside createSubscriberInAppNotifications.
         *
         * Notification failure must never prevent the
         * Maverick tip itself from publishing.
         */
        createSubscriberInAppNotifications({
          type: "maverick_tip",
          title: "New Maverick Tip",
          message:
            `${data.horse || payload.horse} — ` +
            `${data.type || payload.type} ` +
            `at ${data.race || payload.race}.`,
          link: "/smartpunt-calculator-live-picks",
          raceId,
          meetingId,
        })
          .then((notificationResult) => {
            console.log(
              "Maverick subscriber notifications created:",
              {
                raceId,
                raceRunnerId,
                created:
                  notificationResult.created,
              },
            );
          })
          .catch((notificationError) => {
            console.error(
              "Maverick in-app notification failed:",
              {
                raceId,
                raceRunnerId,
                error:
                  notificationError instanceof Error
                    ? notificationError.message
                    : notificationError,
              },
            );
          });
      }
    }
  }

revalidatePath("/");
revalidatePath("/mobile-admin/tips");
revalidatePath("/subscriber-dashboard");
revalidatePath("/smartpunt-calculator-live-picks");
revalidatePath("/my-active-tips");
}
export async function addUserBetAction(
  formData: FormData,
): Promise<ActionResult> {
  try {
    const profile = await getCurrentProfile();

    if (!profile || profile.status !== "active") {
      return {
        success: false,
        error: "Unauthorized",
      };
    }

    const supabase = await createClient();

    const source = String(formData.get("source") ?? "").trim();
    const suggestedTipIdRaw = formData.get("suggested_tip_id");
    const calculatorTipIdRaw = formData.get("calculator_tip_id");

    const raceId = Number(formData.get("race_id") || 0) || null;
    const raceRunnerId =
      Number(formData.get("race_runner_id") || 0) || null;
    const horseId = Number(formData.get("horse_id") || 0) || null;

    const horse = String(formData.get("horse") ?? "").trim();
    const race = String(formData.get("race") ?? "").trim();

    const rawBetType = String(
      formData.get("bet_type") ?? "Win",
    )
      .trim()
      .toLowerCase()
      .replace(/_/g, " ");

    let betType: "Win" | "Place" | "Each Way" | "Strong Win" | "Strong Place";

    if (
      rawBetType === "each way" ||
      rawBetType === "eachway" ||
      rawBetType.includes("each way")
    ) {
      betType = "Each Way";
    } else if (rawBetType.includes("strong place")) {
      betType = "Strong Place";
    } else if (rawBetType.includes("strong win")) {
      betType = "Strong Win";
    } else if (rawBetType.includes("place")) {
      betType = "Place";
    } else {
      betType = "Win";
    }

    const oddsTaken = Number(formData.get("odds_taken") || 0);
    const stakePoints = Number(formData.get("stake_points") || 1);

    const winOddsTaken = Number(
      formData.get("win_odds_taken") || 0,
    );
    const placeOddsTaken = Number(
      formData.get("place_odds_taken") || 0,
    );

    const winStakePoints = Number(
      formData.get("win_stake_points") || 0,
    );
    const placeStakePoints = Number(
      formData.get("place_stake_points") || 0,
    );

    if (!source) {
      return {
        success: false,
        error: "Bet source is required.",
      };
    }

    if (!horse || !race) {
      return {
        success: false,
        error: "Horse and race are required.",
      };
    }

    const normalisedSource = source
      .toLowerCase()
      .replace(/_/g, " ")
      .replace(/\s+/g, " ")
      .trim();

    const requiresRaceRunnerLink = [
      "calculator",
      "head tipper",
      "build my own",
    ].includes(normalisedSource);

    if (
      requiresRaceRunnerLink &&
      (!raceId || !raceRunnerId || !horseId)
    ) {
      return {
        success: false,
        error:
          "This bet could not be linked to its race runner. Refresh the page and try again.",
      };
    }

    if (requiresRaceRunnerLink) {
      const { data: matchingRunner, error: runnerLookupError } =
        await supabase
          .from("race_runners")
          .select("id")
          .eq("id", raceRunnerId)
          .eq("race_id", raceId)
          .eq("horse_id", horseId)
          .maybeSingle();

      if (runnerLookupError) {
        return {
          success: false,
          error: runnerLookupError.message,
        };
      }

      if (!matchingRunner) {
        return {
          success: false,
          error:
            "This bet no longer matches the current race runner. Refresh the page and try again.",
        };
      }
    }

    const isEachWay = betType === "Each Way";

    if (isEachWay) {
      if (
        !Number.isFinite(winOddsTaken) ||
        winOddsTaken <= 1
      ) {
        return {
          success: false,
          error: "Valid win odds are required for an Each Way bet.",
        };
      }

      if (
        !Number.isFinite(placeOddsTaken) ||
        placeOddsTaken <= 1
      ) {
        return {
          success: false,
          error: "Valid place odds are required for an Each Way bet.",
        };
      }

      if (
        !Number.isFinite(winStakePoints) ||
        winStakePoints <= 0
      ) {
        return {
          success: false,
          error: "A valid win stake is required for an Each Way bet.",
        };
      }

      if (
        !Number.isFinite(placeStakePoints) ||
        placeStakePoints <= 0
      ) {
        return {
          success: false,
          error: "A valid place stake is required for an Each Way bet.",
        };
      }
    } else {
      if (
        !Number.isFinite(oddsTaken) ||
        oddsTaken <= 1
      ) {
        return {
          success: false,
          error: "Valid odds are required.",
        };
      }

      if (
        !Number.isFinite(stakePoints) ||
        stakePoints <= 0
      ) {
        return {
          success: false,
          error: "A valid stake is required.",
        };
      }
    }

    const totalStakePoints = isEachWay
      ? Number(
          (
            winStakePoints +
            placeStakePoints
          ).toFixed(2),
        )
      : Number(stakePoints.toFixed(2));

    const payload = {
      user_id: profile.id,

      source,

      suggested_tip_id: suggestedTipIdRaw
        ? Number(suggestedTipIdRaw)
        : null,

      calculator_tip_id: calculatorTipIdRaw
        ? Number(calculatorTipIdRaw)
        : null,

      race_id: raceId,
      race_runner_id: raceRunnerId,
      horse_id: horseId,

      horse,
      race,

      bet_type: betType,

      odds_taken: isEachWay
        ? Number(winOddsTaken.toFixed(2))
        : Number(oddsTaken.toFixed(2)),

      stake_points: totalStakePoints,

      win_odds_taken: isEachWay
        ? Number(winOddsTaken.toFixed(2))
        : null,

      place_odds_taken: isEachWay
        ? Number(placeOddsTaken.toFixed(2))
        : null,

      win_stake_points: isEachWay
        ? Number(winStakePoints.toFixed(2))
        : null,

      place_stake_points: isEachWay
        ? Number(placeStakePoints.toFixed(2))
        : null,

      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    const { error } = await supabase
      .from("user_bets")
      .insert(payload);

    if (error) {
      return {
        success: false,
        error: error.message,
      };
    }

    revalidatePath("/");
    revalidatePath("/subscriber-dashboard");
    revalidatePath("/smartpunt-calculator-live-picks");
    revalidatePath("/my-active-tips");
    revalidatePath("/my-resulted-tips");

    return {
      success: true,
      error: null,
    };
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error
          ? error.message
          : "Failed to add user bet.",
    };
  }
}
// ============================================================
// SMARTPUNT — MY RACE PLAN
// ============================================================

type RacePlanSource =
  | "maverick"
  | "smartpunt"
  | "my_selection";

type RacePlanBetType =
  | "Win"
  | "Place"
  | "Each Way";

export async function addRacePlanItemAction(
  formData: FormData,
): Promise<ActionResult> {
  try {
    const profile = await getCurrentProfile();

    if (!profile || profile.status !== "active") {
      return {
        success: false,
        error: "Unauthorized",
      };
    }

    const supabase = await createClient();

    const raceId =
      Number(formData.get("race_id") || 0);

    const raceRunnerId =
      Number(
        formData.get("race_runner_id") || 0,
      );

    const horseId =
      Number(formData.get("horse_id") || 0);

    const source = String(
      formData.get("source") ?? "",
    )
      .trim()
      .toLowerCase();

    const rawBetType = String(
      formData.get("bet_type") ?? "",
    )
      .trim()
      .toLowerCase()
      .replace(/_/g, " ")
      .replace(/\s+/g, " ");

    const suggestedTipIdRaw =
      formData.get("suggested_tip_id");

    const calculatorTipIdRaw =
      formData.get("calculator_tip_id");

    const allowedSources: RacePlanSource[] = [
      "maverick",
      "smartpunt",
      "my_selection",
    ];

    if (
      !allowedSources.includes(
        source as RacePlanSource,
      )
    ) {
      return {
        success: false,
        error: "Invalid Race Plan source.",
      };
    }

    let betType: RacePlanBetType;

    if (
      rawBetType === "each way" ||
      rawBetType === "eachway"
    ) {
      betType = "Each Way";
    } else if (rawBetType === "place") {
      betType = "Place";
    } else if (rawBetType === "win") {
      betType = "Win";
    } else {
      return {
        success: false,
        error: "Invalid Race Plan bet type.",
      };
    }

    if (
      !raceId ||
      !raceRunnerId ||
      !horseId
    ) {
      return {
        success: false,
        error:
          "This selection could not be linked to its race runner. Refresh the page and try again.",
      };
    }

    /*
     * Validate the supplied runner against the database.
     *
     * Never trust race/runner/horse IDs supplied by the
     * browser without checking that they genuinely belong
     * together.
     */
    const {
      data: matchingRunner,
      error: runnerLookupError,
    } = await supabase
      .from("race_runners")
      .select("id, race_id, horse_id")
      .eq("id", raceRunnerId)
      .eq("race_id", raceId)
      .eq("horse_id", horseId)
      .maybeSingle();

    if (runnerLookupError) {
      return {
        success: false,
        error: runnerLookupError.message,
      };
    }

    if (!matchingRunner) {
      return {
        success: false,
        error:
          "This selection no longer matches the current race runner. Refresh the page and try again.",
      };
    }

    /*
     * Get the race's meeting date from SmartPunt itself.
     *
     * The browser does NOT decide which Race Plan day
     * this selection belongs to.
     */
    const {
      data: raceRow,
      error: raceLookupError,
    } = await supabase
      .from("races")
      .select(`
        id,
        meeting_id,
        meetings (
          id,
          meeting_date
        )
      `)
      .eq("id", raceId)
      .maybeSingle();

    if (raceLookupError) {
      return {
        success: false,
        error: raceLookupError.message,
      };
    }

    if (!raceRow) {
      return {
        success: false,
        error: "Race could not be found.",
      };
    }

    const meetingRelation =
      Array.isArray((raceRow as any).meetings)
        ? (raceRow as any).meetings[0]
        : (raceRow as any).meetings;

    const raceDate = String(
      meetingRelation?.meeting_date || "",
    ).trim();

    if (!raceDate) {
      return {
        success: false,
        error:
          "Race date could not be determined.",
      };
    }

    /*
     * New selections go to the end of that subscriber's
     * Race Plan. The subscriber can reorder them later.
     */
    const {
      data: existingItems,
      error: orderLookupError,
    } = await supabase
      .from("race_plan_items")
      .select("sort_order")
      .eq("user_id", profile.id)
      .eq("race_date", raceDate)
      .order("sort_order", {
        ascending: false,
      })
      .limit(1);

    if (orderLookupError) {
      return {
        success: false,
        error: orderLookupError.message,
      };
    }

    const highestSortOrder =
      existingItems &&
      existingItems.length > 0
        ? Number(
            existingItems[0].sort_order || 0,
          )
        : -1;

    const payload = {
      user_id: profile.id,

      race_id: raceId,
      race_runner_id: raceRunnerId,
      horse_id: horseId,

      source: source as RacePlanSource,
      bet_type: betType,

      suggested_tip_id:
        suggestedTipIdRaw &&
        Number(suggestedTipIdRaw) > 0
          ? Number(suggestedTipIdRaw)
          : null,

      calculator_tip_id:
        calculatorTipIdRaw &&
        Number(calculatorTipIdRaw) > 0
          ? Number(calculatorTipIdRaw)
          : null,

      race_date: raceDate,

      sort_order:
        highestSortOrder + 1,

      created_at:
        new Date().toISOString(),

      updated_at:
        new Date().toISOString(),
    };

    const { error: insertError } =
      await supabase
        .from("race_plan_items")
        .insert(payload);

    if (insertError) {
      /*
       * PostgreSQL unique violation.
       *
       * Treat duplicate tapping as a friendly Race Plan
       * response rather than exposing a database error.
       */
      if (insertError.code === "23505") {
        return {
          success: false,
          error:
            "This selection is already in My Race Plan.",
        };
      }

      return {
        success: false,
        error: insertError.message,
      };
    }

    revalidatePath(
      "/smartpunt-calculator-live-picks",
    );

    return {
      success: true,
      error: null,
    };
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error
          ? error.message
          : "Could not add this selection to My Race Plan.",
    };
  }
}

export async function removeRacePlanItemAction(
  formData: FormData,
): Promise<ActionResult> {
  try {
    const profile = await getCurrentProfile();

    if (!profile || profile.status !== "active") {
      return {
        success: false,
        error: "Unauthorized",
      };
    }

    const racePlanItemId =
      Number(
        formData.get(
          "race_plan_item_id",
        ) || 0,
      );

    if (!racePlanItemId) {
      return {
        success: false,
        error:
          "Race Plan selection could not be identified.",
      };
    }

    const supabase = await createClient();

    /*
     * Explicit user_id filter is intentional even though
     * RLS also protects the table.
     */
    const { error } = await supabase
      .from("race_plan_items")
      .delete()
      .eq("id", racePlanItemId)
      .eq("user_id", profile.id);

    if (error) {
      return {
        success: false,
        error: error.message,
      };
    }

    revalidatePath(
      "/smartpunt-calculator-live-picks",
    );

    return {
      success: true,
      error: null,
    };
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error
          ? error.message
          : "Could not remove this selection from My Race Plan.",
    };
  }
}
export async function reorderRacePlanItemsAction(
  formData: FormData,
): Promise<ActionResult> {
  try {
    const profile = await getCurrentProfile();

    if (!profile || profile.status !== "active") {
      return {
        success: false,
        error: "Unauthorized",
      };
    }

    const raceDate = String(
      formData.get("race_date") ?? "",
    ).trim();

    const orderedIdsRaw = String(
      formData.get("ordered_ids") ?? "",
    ).trim();

    if (!raceDate) {
      return {
        success: false,
        error: "Race Plan date is required.",
      };
    }

    let orderedIds: number[];

    try {
      const parsed = JSON.parse(orderedIdsRaw);

      if (!Array.isArray(parsed)) {
        throw new Error(
          "Race Plan order must be an array.",
        );
      }

      orderedIds = parsed.map((value) =>
        Number(value),
      );
    } catch {
      return {
        success: false,
        error:
          "Race Plan order could not be read.",
      };
    }

    if (
      orderedIds.some(
        (id) =>
          !Number.isInteger(id) ||
          id <= 0,
      )
    ) {
      return {
        success: false,
        error:
          "Race Plan contains an invalid selection.",
      };
    }

    if (
      new Set(orderedIds).size !==
      orderedIds.length
    ) {
      return {
        success: false,
        error:
          "Race Plan contains duplicate selections.",
      };
    }

    const supabase = await createClient();

    /*
     * SECURITY / INTEGRITY:
     *
     * Read the subscriber's actual items for this date
     * before changing anything.
     *
     * The browser is not allowed to reorder another
     * subscriber's items or move selections between dates.
     */
    const {
      data: existingItems,
      error: lookupError,
    } = await supabase
      .from("race_plan_items")
      .select("id")
      .eq("user_id", profile.id)
      .eq("race_date", raceDate);

    if (lookupError) {
      return {
        success: false,
        error: lookupError.message,
      };
    }

    const existingIds = (
      existingItems || []
    )
      .map((item) => Number(item.id))
      .sort((a, b) => a - b);

    const requestedIds = [
      ...orderedIds,
    ].sort((a, b) => a - b);

    /*
     * Require the submitted order to contain exactly
     * the subscriber's Race Plan items for that day.
     *
     * Nothing missing.
     * Nothing extra.
     */
    if (
      existingIds.length !==
        requestedIds.length ||
      existingIds.some(
        (id, index) =>
          id !== requestedIds[index],
      )
    ) {
      return {
        success: false,
        error:
          "My Race Plan changed while it was being reordered. Refresh and try again.",
      };
    }

    /*
     * Update each subscriber-owned item.
     *
     * RLS protects every update and user_id/date are
     * explicitly included as an additional safeguard.
     */
    for (
      let index = 0;
      index < orderedIds.length;
      index += 1
    ) {
      const itemId = orderedIds[index];

      const { error: updateError } =
        await supabase
          .from("race_plan_items")
          .update({
            sort_order: index,
            updated_at:
              new Date().toISOString(),
          })
          .eq("id", itemId)
          .eq("user_id", profile.id)
          .eq("race_date", raceDate);

      if (updateError) {
        return {
          success: false,
          error: updateError.message,
        };
      }
    }

    revalidatePath(
      "/smartpunt-calculator-live-picks",
    );

    return {
      success: true,
      error: null,
    };
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error
          ? error.message
          : "Could not reorder My Race Plan.",
    };
  }
}
export async function publishSmartPuntCalculatorTipAction(
  formData: FormData,
): Promise<void> {
  try {
const profile = await requireAdmin();

    const sendNotification =
      String(formData.get("send_notification") ?? "") === "true";

    const payload = {
      meeting_id: Number(formData.get("meeting_id") || 0) || null,
      race_id: Number(formData.get("race_id") || 0) || null,
      race_runner_id: Number(formData.get("race_runner_id") || 0) || null,
      horse_id: Number(formData.get("horse_id") || 0) || null,
      race: String(formData.get("race") ?? ""),
      horse: String(formData.get("horse") ?? ""),
      bet_type: String(formData.get("bet_type") ?? "Win"),
      confidence: String(formData.get("confidence") ?? "High"),
      score: Number(formData.get("score") || 0),
      win_percent: Number(formData.get("win_percent") || 0),
      place_percent: Number(formData.get("place_percent") || 0),
      race_gap: Number(formData.get("race_gap") || 0),
      race_confidence_percent: Number(
        formData.get("race_confidence_percent") || 0,
      ),
      race_confidence_tier: String(
        formData.get("race_confidence_tier") ?? "",
      ),
      status: "active",
      created_by: profile.id,
      updated_at: new Date().toISOString(),
    };

    if (!payload.race_id || !payload.race_runner_id || !payload.horse_id) {
      throw new Error("Race, runner, and horse are required for calculator tips.");
    }

    const supabase = await createClient();

    const { data: linkedRace, error: linkedRaceError } = await supabase
      .from("races")
      .select("id, status")
      .eq("id", payload.race_id)
      .maybeSingle();

    if (linkedRaceError) {
      throw new Error(linkedRaceError.message);
    }

    if (!linkedRace) {
      throw new Error("The selected race could not be found.");
    }

    if (String(linkedRace.status || "") === "draft") {
      throw new Error(
        "Draft races are available for admin analysis only. Publish the race before sharing calculator tips with subscribers.",
      );
    }

    const insertedRows = await serviceRoleFetch("smartpunt_calculator_tips?select=*", {
      method: "POST",
      headers: {
        Prefer: "return=representation",
      },
      body: JSON.stringify(payload),
    });
const data = Array.isArray(insertedRows) ? insertedRows[0] : insertedRows;

if (!data) {
  throw new Error("Calculator tip was not created.");
}

if (sendNotification && data) {
  sendSmartPuntCalculatorTipNotifications({
    race: data.race || payload.race,
    horse: data.horse || payload.horse,
    betType: data.bet_type || payload.bet_type,
    score: Number(data.score || payload.score),
    winPercent: Number(data.win_percent || payload.win_percent),
    placePercent: Number(data.place_percent || payload.place_percent),
    raceConfidencePercent: Number(
      data.race_confidence_percent || payload.race_confidence_percent,
    ),
    raceConfidenceTier:
      data.race_confidence_tier || payload.race_confidence_tier,
    raceGap: Number(data.race_gap || payload.race_gap),
  }).catch((notificationError) => {
    console.error(
      "Calculator notification failed:",
      notificationError,
    );
  });
}

return;
  } catch (error) {
    throw new Error(
      error instanceof Error
        ? error.message
        : "Failed to publish calculator tip.",
    );
  }
}
export async function deleteSuggestedTipAction(
  formData: FormData,
): Promise<void> {
  await requireAdmin();

  const id = Number(formData.get("id"));
  const supabase = await createClient();

const { data: tip, error: tipError } = await supabase
  .from("suggested_tips")
  .select("id, race_start_at, settled_at")
  .eq("id", id)
  .single();

  if (tipError) {
    throw new Error(tipError.message);
  }

  const now = new Date();

  if (tip?.race_start_at) {
    const raceStart = new Date(tip.race_start_at);

if (raceStart <= now) {
  throw new Error(
    "This Maverick tip cannot be cancelled because the scheduled race time has already passed. The tip must remain in SmartPunt so its result and performance history stay accurate.",
  );
}
  }

  const { error } = await supabase
    .from("suggested_tips")
    .delete()
    .eq("id", id);

  if (error) {
    throw new Error(error.message);
  }

revalidatePath("/");
revalidatePath("/mobile-admin/tips");
revalidatePath("/subscriber-dashboard");
revalidatePath("/smartpunt-calculator-live-picks");
revalidatePath("/my-active-tips");

if (tip?.settled_at) {
  revalidatePath("/resulted-tips");
  revalidatePath("/my-resulted-tips");
}
}

export async function upsertWatchItem(
  formData: FormData,
): Promise<void> {
  const profile = await requireAdmin();

  const id = String(
    formData.get("id") ?? "",
  ).trim();

  const meetingId = Number(
    formData.get("meeting_id") || 0,
  );

  const raceId = Number(
    formData.get("race_id") || 0,
  );

  const raceRunnerId = Number(
    formData.get("race_runner_id") || 0,
  );

  const horseId = Number(
    formData.get("horse_id") || 0,
  );

  if (
    !meetingId ||
    !raceId ||
    !raceRunnerId ||
    !horseId
  ) {
    throw new Error(
      "A Watch Suggestion must be linked to a published race and horse.",
    );
  }

  const supabase =
    await createClient();

  /*
   * Validate the full relationship so a stale
   * browser selection cannot save the wrong horse
   * against the wrong race.
   */
  const {
    data: linkedRunner,
    error: linkedRunnerError,
  } = await supabase
    .from("race_runners")
    .select(`
      id,
      race_id,
      horse_id,
      races!inner (
        id,
        meeting_id,
        status
      )
    `)
    .eq("id", raceRunnerId)
    .eq("race_id", raceId)
    .eq("horse_id", horseId)
    .eq(
      "races.meeting_id",
      meetingId,
    )
    .maybeSingle();

  if (linkedRunnerError) {
    throw new Error(
      linkedRunnerError.message,
    );
  }

  if (!linkedRunner) {
    throw new Error(
      "The selected horse no longer matches this race. Refresh the page and try again.",
    );
  }

const [
  raceRows,
  meetingRows,
  horseRows,
] = await Promise.all([
  serviceRoleSelect(
    `races?select=id,meeting_id,race_number,race_name,distance_m&id=eq.${raceId}&limit=1`,
  ) as Promise<Array<any> | null>,

  serviceRoleSelect(
    `meetings?select=id,meeting_name,meeting_date&id=eq.${meetingId}&limit=1`,
  ) as Promise<Array<any> | null>,

  serviceRoleSelect(
    `horses?select=id,horse_name&id=eq.${horseId}&limit=1`,
  ) as Promise<Array<any> | null>,
]);

  const race =
    raceRows?.[0] || null;

  const meeting =
    meetingRows?.[0] || null;

  const horse =
    horseRows?.[0] || null;

  if (
    !race ||
    !meeting ||
    !horse
  ) {
    throw new Error(
      "The selected Watch Suggestion could not be fully resolved.",
    );
  }

  const raceLabel =
    `${meeting.meeting_name} R${race.race_number} ` +
    `${race.race_name}` +
    `${
      race.distance_m
        ? ` — ${race.distance_m}m`
        : ""
    }`;

  const payload = {
    meeting_id: meetingId,
    race_id: raceId,
    race_runner_id: raceRunnerId,
    horse_id: horseId,

    race: raceLabel,

    horse:
      String(
        horse.horse_name || "",
      ),

    label: String(
      formData.get("label") ??
        "Horse to Watch",
    ),

    commentary: String(
      formData.get("commentary") ??
        "",
    ),

    created_by: profile.id,

    updated_at:
      new Date().toISOString(),
  };

  const query = id
    ? supabase
        .from("watchlist_items")
        .update(payload)
        .eq("id", Number(id))
    : supabase
        .from("watchlist_items")
        .insert(payload);

  const { error } =
    await query;

  if (error) {
    throw new Error(
      error.message,
    );
  }

revalidatePath(
  "/subscriber-dashboard",
);
revalidatePath(
  "/smartpunt-calculator-live-picks",
);
}

export async function deleteWatchItemAction(formData: FormData): Promise<void> {
  await requireAdmin();

  const id = Number(formData.get("id"));

  if (!id) {
    throw new Error("Watch item is required.");
  }

  const supabase = await createClient();

  const { error } = await supabase
    .from("watchlist_items")
    .delete()
    .eq("id", id);

  if (error) {
    throw new Error(error.message);
  }
}

export async function upsertLongTermBet(
  formData: FormData,
): Promise<void> {
  const profile = await requireAdmin();

  const id = String(
    formData.get("id") ?? "",
  ).trim();

  const isNew = !id;

  const horse = String(
    formData.get("horse") ?? "",
  ).trim();

  const meeting = String(
    formData.get("meeting") ?? "",
  ).trim();

  const raceNumberRaw = String(
    formData.get("race_number") ?? "",
  ).trim();

  const raceDate = String(
    formData.get("race_date") ?? "",
  ).trim();

  const betType = String(
    formData.get("bet_type") ?? "Win",
  ).trim();

  const odds = String(
    formData.get("odds") ?? "",
  ).trim();

  const raceNumber = raceNumberRaw
    ? Number(raceNumberRaw)
    : null;

  if (!horse) {
    throw new Error(
      "Horse is required.",
    );
  }

  if (!meeting) {
    throw new Error(
      "Meeting is required.",
    );
  }

  if (
    raceNumber === null ||
    !Number.isInteger(raceNumber) ||
    raceNumber < 1
  ) {
    throw new Error(
      "Enter a valid race number.",
    );
  }

  if (!raceDate) {
    throw new Error(
      "Race date is required.",
    );
  }

  if (!betType) {
    throw new Error(
      "Bet type is required.",
    );
  }

  if (!odds) {
    throw new Error(
      "Odds are required.",
    );
  }

  const payload = {
    /*
     * Keep legacy fields present but no longer
     * depend on them for the new Get On Early flow.
     */
    title: "",
    commentary: "",

    horse,
    meeting,
    race_number: raceNumber,
    race_date: raceDate,

    race_start_at: null,
    race_timezone: null,

    bet_type: betType,
    odds,

    created_by: profile.id,
    updated_at:
      new Date().toISOString(),
  };

  const supabase =
    await createClient();

  if (id) {
    const { error } =
      await supabase
        .from("long_term_bets")
        .update(payload)
        .eq("id", Number(id));

    if (error) {
      throw new Error(
        error.message,
      );
    }
  } else {
    const { data, error } =
      await supabase
        .from("long_term_bets")
        .insert(payload)
        .select()
        .single();

    if (error) {
      throw new Error(
        error.message,
      );
    }

if (isNew && data) {
  sendGetOnEarlyNotifications({
    title:
      `${horse} — ${meeting} R${raceNumber}`,
    horse,
    betType,
    odds,
    commentary: "",
  }).catch((notificationError) => {
    console.error(
      "Get On Early notification failed:",
      notificationError,
    );
  });
}
  }

revalidatePath(
  "/long-term-bets",
);
revalidatePath(
  "/subscriber-dashboard",
);
revalidatePath(
  "/smartpunt-calculator-live-picks",
);
}
export async function deleteLongTermBetAction(
  formData: FormData,
): Promise<void> {
  await requireAdmin();

  const id = Number(formData.get("id"));

  if (!id) {
    throw new Error("Get On Early item is required.");
  }

  const supabase = await createClient();

  const { error } = await supabase
    .from("long_term_bets")
    .delete()
    .eq("id", id);

  if (error) {
    throw new Error(error.message);
  }
}
type MaverickExoticSelectionInput = {
  race_runner_id: number;
  positions?: number[];
};

export async function upsertMaverickExoticTipAction(
  formData: FormData,
): Promise<void> {
  const profile = await requireAdmin();

  const id = Number(
    formData.get("id") || 0,
  );

  const raceId = Number(
    formData.get("race_id") || 0,
  );

  const rawBetType = String(
    formData.get("bet_type") || "",
  )
    .trim()
    .toLowerCase();

  const rawMode = String(
    formData.get("mode") || "",
  )
    .trim()
    .toLowerCase();

  const selectionsJson = String(
    formData.get("selections") || "[]",
  );

  if (!raceId) {
    throw new Error(
      "Select a race first.",
    );
  }

  if (
    rawBetType !== "quinella" &&
    rawBetType !== "trifecta"
  ) {
    throw new Error(
      "Bet type must be Quinella or Trifecta.",
    );
  }

  const betType:
    | "quinella"
    | "trifecta" =
    rawBetType;

  let mode:
    | "all_ways"
    | "positional"
    | null = null;

  if (betType === "trifecta") {
    if (
      rawMode !== "all_ways" &&
      rawMode !== "positional"
    ) {
      throw new Error(
        "Choose All Ways or Set Positions for the Trifecta.",
      );
    }

    mode = rawMode;
  }

  let suppliedSelections:
    MaverickExoticSelectionInput[] = [];

  try {
    const parsed =
      JSON.parse(selectionsJson);

    if (!Array.isArray(parsed)) {
      throw new Error(
        "Selections must be an array.",
      );
    }

    suppliedSelections =
      parsed.map((selection) => ({
        race_runner_id: Number(
          selection?.race_runner_id,
        ),

        positions:
          Array.isArray(
            selection?.positions,
          )
            ? selection.positions
                .map(Number)
                .filter(
                  (position: number) =>
                    [1, 2, 3].includes(
                      position,
                    ),
                )
            : [],
      }));
  } catch {
    throw new Error(
      "The exotic selections could not be read.",
    );
  }

  const runnerIds = Array.from(
    new Set(
      suppliedSelections
        .map((selection) =>
          Number(
            selection.race_runner_id,
          ),
        )
        .filter(Boolean),
    ),
  );

  if (
    runnerIds.length !==
    suppliedSelections.length
  ) {
    throw new Error(
      "Each selected horse must be unique.",
    );
  }

if (
  betType === "quinella" &&
  (
    runnerIds.length < 2 ||
    runnerIds.length > 4
  )
) {
  throw new Error(
    "A Quinella requires between 2 and 4 horses.",
  );
}

  if (
    betType === "trifecta" &&
    (
      runnerIds.length < 3 ||
      runnerIds.length > 8
    )
  ) {
    throw new Error(
      "A Trifecta requires between 3 and 8 horses.",
    );
  }

  if (
    betType === "trifecta" &&
    mode === "positional"
  ) {
    const hasFirst =
      suppliedSelections.some(
        (selection) =>
          selection.positions?.includes(
            1,
          ),
      );

    const hasSecond =
      suppliedSelections.some(
        (selection) =>
          selection.positions?.includes(
            2,
          ),
      );

    const hasThird =
      suppliedSelections.some(
        (selection) =>
          selection.positions?.includes(
            3,
          ),
      );

    if (
      !hasFirst ||
      !hasSecond ||
      !hasThird
    ) {
      throw new Error(
        "A positional Trifecta needs at least one horse available for 1st, 2nd and 3rd.",
      );
    }

    const horseWithoutPosition =
      suppliedSelections.find(
        (selection) =>
          !selection.positions?.length,
      );

    if (horseWithoutPosition) {
      throw new Error(
        "Every horse in a positional Trifecta must have at least one finishing position selected.",
      );
    }
  }

  const supabase =
    await createClient();

  const {
    data: race,
    error: raceError,
  } = await supabase
    .from("races")
    .select(
      "id, status",
    )
    .eq("id", raceId)
    .maybeSingle();

  if (raceError) {
    throw new Error(
      raceError.message,
    );
  }

  if (!race) {
    throw new Error(
      "The selected race could not be found.",
    );
  }

  if (
    String(race.status || "") !==
    "published"
  ) {
    throw new Error(
      "Exotic tips can only be published against a published race.",
    );
  }

  const {
    data: runnerRows,
    error: runnerError,
  } = await supabase
    .from("race_runners")
    .select(
      "id, race_id, horse_id, runner_number, scratched",
    )
    .in("id", runnerIds)
    .eq("race_id", raceId);

  if (runnerError) {
    throw new Error(
      runnerError.message,
    );
  }

  if (
    (runnerRows || []).length !==
    runnerIds.length
  ) {
    throw new Error(
      "One or more selected horses no longer belong to this race. Refresh and try again.",
    );
  }

  if (
    (runnerRows || []).some(
      (runner) =>
        runner.scratched === true,
    )
  ) {
    throw new Error(
      "A scratched horse cannot be included in an exotic tip.",
    );
  }

  const horseIds = Array.from(
    new Set(
      (runnerRows || [])
        .map((runner) =>
          Number(runner.horse_id),
        )
        .filter(Boolean),
    ),
  );

  const {
    data: horseRows,
    error: horseError,
  } = horseIds.length
    ? await supabase
        .from("horses")
        .select(
          "id, horse_name",
        )
        .in("id", horseIds)
    : {
        data: [],
        error: null,
      };

  if (horseError) {
    throw new Error(
      horseError.message,
    );
  }

  const horseMap =
    new Map(
      (horseRows || []).map(
        (horse) => [
          Number(horse.id),
          horse,
        ],
      ),
    );

  const suppliedByRunnerId =
    new Map(
      suppliedSelections.map(
        (selection) => [
          Number(
            selection.race_runner_id,
          ),
          selection,
        ],
      ),
    );

  const selections =
    runnerIds.map(
      (runnerId) => {
        const runner =
          (runnerRows || []).find(
            (row) =>
              Number(row.id) ===
              runnerId,
          );

        if (!runner) {
          throw new Error(
            "A selected runner could not be resolved.",
          );
        }

        const horse =
          horseMap.get(
            Number(
              runner.horse_id,
            ),
          );

        if (!horse) {
          throw new Error(
            "A selected horse could not be resolved.",
          );
        }

        const supplied =
          suppliedByRunnerId.get(
            runnerId,
          );

        return {
          race_runner_id:
            Number(runner.id),

          horse_id:
            Number(
              runner.horse_id,
            ),

          horse:
            String(
              horse.horse_name ||
                "",
            ),

          runner_number:
            runner.runner_number !==
              null &&
            runner.runner_number !==
              undefined
              ? Number(
                  runner.runner_number,
                )
              : null,

          ...(
            betType ===
              "trifecta" &&
            mode === "positional"
              ? {
                  positions:
                    Array.from(
                      new Set(
                        supplied
                          ?.positions ||
                          [],
                      ),
                    ).sort(
                      (
                        a,
                        b,
                      ) =>
                        a - b,
                    ),
                }
              : {}
          ),
        };
      },
    );

  const payload = {
    race_id: raceId,

    bet_type: betType,

    mode:
      betType === "trifecta"
        ? mode
        : null,

    selections,

    created_by:
      profile.id,

    updated_at:
      new Date().toISOString(),
  };

  if (id) {
    const { error } =
      await supabase
        .from(
          "maverick_exotic_tips",
        )
        .update(payload)
        .eq("id", id);

    if (error) {
      throw new Error(
        error.message,
      );
    }
  } else {
    const { error } =
      await supabase
        .from(
          "maverick_exotic_tips",
        )
        .insert(payload);

    if (error) {
      throw new Error(
        error.message,
      );
    }
  }

  revalidatePath(
    "/smartpunt-calculator-live-picks",
  );

  revalidatePath(
    "/mobile-admin/exotics",
  );
}

export async function deleteMaverickExoticTipAction(
  formData: FormData,
): Promise<void> {
  await requireAdmin();

  const id = Number(
    formData.get("id") || 0,
  );

  if (!id) {
    throw new Error(
      "Exotic tip is required.",
    );
  }

  const supabase =
    await createClient();

  const { error } =
    await supabase
      .from(
        "maverick_exotic_tips",
      )
      .delete()
      .eq("id", id);

  if (error) {
    throw new Error(
      error.message,
    );
  }

  revalidatePath(
    "/smartpunt-calculator-live-picks",
  );

  revalidatePath(
    "/mobile-admin/exotics",
  );
}
export async function createMeetingAction(
  formData: FormData,
): Promise<ActionResult> {
  try {
    const profile = await requireRacingAdmin();
    const supabase = await createClient();

    const meetingName = String(formData.get("meeting_name") ?? "").trim();
    const meetingDate = String(formData.get("meeting_date") ?? "").trim();
    const trackCondition = String(formData.get("track_condition") ?? "").trim();

    if (!meetingName || !meetingDate) {
      return { success: false, error: "Meeting name and date are required." };
    }

    const { data: existingMeetings, error: existingError } = await supabase
      .from("meetings")
      .select("*")
      .eq("meeting_date", meetingDate)
      .ilike("meeting_name", meetingName)
      .limit(1);

    if (existingError) {
      return {
        success: false,
        error: existingError.message,
      };
    }

    let meeting = existingMeetings?.[0] || null;

    if (!meeting) {
      const { data: insertedMeeting, error } = await supabase
        .from("meetings")
        .insert({
          meeting_name: meetingName,
          meeting_date: meetingDate,
          track_condition: trackCondition || null,
          created_by: profile.id,
          updated_at: new Date().toISOString(),
        })
        .select("*")
        .single();

      if (error) {
        return {
          success: false,
          error: error.message,
        };
      }

      meeting = insertedMeeting;
    }

return { success: true, error: null, meeting };
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error ? error.message : "Failed to create meeting.",
    };
  }
}

export async function deleteMeetingAction(
  formData: FormData,
): Promise<ActionResult> {
  try {
    await requireRacingAdmin();

    const meetingId = Number(formData.get("meeting_id"));

    if (!meetingId) {
      return { success: false, error: "Meeting is required." };
    }

    const pfDeletionBlockReason =
      await getPuntingFormDeletionBlockReason(
        "meeting",
        meetingId,
      );

    if (pfDeletionBlockReason) {
      return {
        success: false,
        error: pfDeletionBlockReason,
      };
    }

    const races = (await serviceRoleSelect(
      `races?meeting_id=eq.${meetingId}&select=id`,
    )) as Array<{ id: number }> | null;

    const raceIds = (races || [])
      .map((race) => Number(race.id))
      .filter(Boolean);

    if (raceIds.length > 0) {
      const deletionBlockReason =
        await getRaceDeletionBlockReason(
          raceIds,
        );

      if (deletionBlockReason) {
        return {
          success: false,
          error:
            "This meeting cannot be deleted. " +
            deletionBlockReason,
        };
      }

    }

    await protectedDelete("meeting", meetingId);

    revalidatePath("/admin/race-builder");
    revalidatePath("/current-races");
    revalidatePath("/race-archive");
    revalidatePath("/");
    revalidatePath("/resulted-tips");
    revalidatePath("/my-resulted-tips");

    return { success: true, error: null };
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error ? error.message : "Failed to delete meeting.",
    };
  }
}
export async function updateMeetingDetailsAction(
  formData: FormData,
): Promise<ActionResult> {
  try {
    await requireRacingAdmin();

    const supabase = await createClient();

    const meetingId = Number(formData.get("meeting_id"));
    const meetingName = String(formData.get("meeting_name") || "").trim();
    const meetingDate = String(formData.get("meeting_date") || "").trim();

    if (!meetingId) {
      return { success: false, error: "Meeting is required." };
    }

    if (!meetingName) {
      return { success: false, error: "Meeting name is required." };
    }

    if (!meetingDate) {
      return { success: false, error: "Meeting date is required." };
    }

    const { error } = await supabase
      .from("meetings")
      .update({
        meeting_name: meetingName,
        meeting_date: meetingDate,
        updated_at: new Date().toISOString(),
      })
      .eq("id", meetingId);

    if (error) {
      return { success: false, error: error.message };
    }

    revalidatePath("/current-races");
    revalidatePath("/admin/race-builder");
    revalidatePath("/admin/calculator");
    revalidatePath("/admin/calculator-report");
    revalidatePath("/");

    return { success: true, error: null };
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error
          ? error.message
          : "Failed to update meeting.",
    };
  }
}

export async function updateRaceDetailsAction(
  formData: FormData,
): Promise<ActionResult> {
  try {
    await requireRacingAdmin();

    const supabase = await createClient();

    const raceId = Number(formData.get("race_id"));
    const raceNumber = Number(formData.get("race_number"));
    const raceName = String(formData.get("race_name") || "").trim();
const distanceRaw = String(formData.get("distance_m") || "").trim();
const distanceM = distanceRaw ? Number(distanceRaw) : null;
const placeTermsRaw = String(formData.get("place_terms") || "top_3").trim();

const placeTerms = ["win_only", "top_2", "top_3"].includes(placeTermsRaw)
  ? placeTermsRaw
  : "top_3";

    if (!raceId) {
      return { success: false, error: "Race is required." };
    }

    if (!raceNumber || raceNumber <= 0) {
      return { success: false, error: "Race number is required." };
    }

    if (!raceName) {
      return { success: false, error: "Race name is required." };
    }

    const { error } = await supabase
      .from("races")
      .update({
        race_number: raceNumber,
        race_name: raceName,
distance_m:
  distanceM !== null && Number.isFinite(distanceM) ? distanceM : null,
place_terms: placeTerms,
updated_at: new Date().toISOString(),
      })
      .eq("id", raceId);

    if (error) {
      return { success: false, error: error.message };
    }

    revalidatePath("/current-races");
    revalidatePath("/admin/race-builder");
    revalidatePath("/admin/calculator");
    revalidatePath("/admin/calculator-report");
    revalidatePath("/");

    return { success: true, error: null };
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error ? error.message : "Failed to update race.",
    };
  }
}

export async function createRaceAction(
  formData: FormData,
): Promise<ActionResult> {
  try {
    const profile = await requireRacingAdmin();
    const supabase = await createClient();

    const meetingId = Number(formData.get("meeting_id"));
    const raceNumber = Number(formData.get("race_number"));
    const raceNameRaw = String(formData.get("race_name") ?? "").trim();
const distanceRaw = String(formData.get("distance_m") ?? "").trim();
const placeTermsRaw = String(formData.get("place_terms") ?? "top_3").trim();

const placeTerms = ["win_only", "top_2", "top_3"].includes(placeTermsRaw)
  ? placeTermsRaw
  : "top_3";

    if (!meetingId || !raceNumber) {
      return { success: false, error: "Meeting and race number are required." };
    }

    const distanceValue = distanceRaw ? Number(distanceRaw) : null;
    const raceName = raceNameRaw || `Race ${raceNumber}`;

    const { data: existingRaces, error: existingError } = await supabase
      .from("races")
      .select("*")
      .eq("meeting_id", meetingId)
      .eq("race_number", raceNumber)
      .limit(1);

    if (existingError) {
      return {
        success: false,
        error: existingError.message,
      };
    }

    let race = existingRaces?.[0] || null;

    if (!race) {
      const { data: insertedRace, error } = await supabase
        .from("races")
        .insert({
          meeting_id: meetingId,
          race_number: raceNumber,
          race_name: raceName,
distance_m: Number.isNaN(distanceValue as number)
  ? null
  : distanceValue,
place_terms: placeTerms,
status: "draft",
          published_at: null,
          created_by: profile.id,
          updated_at: new Date().toISOString(),
        })
        .select("*")
        .single();

      if (error) {
        return {
          success: false,
          error: error.message,
        };
      }

      race = insertedRace;
    }

return { success: true, error: null, race };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : "Failed to create race.",
    };
  }
}

export async function toggleRacePublishAction(
  formData: FormData,
): Promise<ActionResult> {
  try {
    await requireRacingAdmin();
    const supabase = await createClient();

    const raceId = Number(formData.get("race_id"));
    const nextStatus = String(formData.get("next_status") ?? "").trim();

    if (!raceId || !nextStatus) {
      return {
        success: false,
        error: "Race and status are required.",
      };
    }

    if (
      !["draft", "published", "closed"].includes(
        nextStatus,
      )
    ) {
      return {
        success: false,
        error: "Invalid race status.",
      };
    }

    const { data: raceBeforeUpdate, error: raceLoadError } =
      await supabase
        .from("races")
        .select(
          `
            id,
            meeting_id,
            status,
            meetings (
              id,
              calculator_released_at
            )
          `,
        )
        .eq("id", raceId)
        .maybeSingle();

    if (raceLoadError) {
      return {
        success: false,
        error: raceLoadError.message,
      };
    }

    if (!raceBeforeUpdate) {
      return {
        success: false,
        error: "Race could not be found.",
      };
    }

    await assertManualMaintenanceClear(
      raceId,
      null,
    );

    const payload = {
      status: nextStatus,
      published_at:
        nextStatus === "published"
          ? new Date().toISOString()
          : null,
      updated_at: new Date().toISOString(),
    };

    const { error } = await supabase
      .from("races")
      .update(payload)
      .eq("id", raceId);

    if (error) {
      return {
        success: false,
        error: error.message,
      };
    }

    /*
     * SMARTPUNT RACE REPUBLISH SNAPSHOT
     *
     * A race returned to Race Builder may have had its
     * previous Calculator snapshot deliberately removed
     * because the field was incorrect.
     *
     * When that race is published again, rebuild its
     * authoritative pre-race prediction from the corrected
     * field.
     *
     * If Race Day has already been released, this must use
     * the approved live-refresh pathway.
     *
     * If Race Day has not yet been released, create the
     * normal pre-release publish snapshot.
     *
     * This must never recalculate a race that has started
     * being resulted.
     */
    if (nextStatus === "published") {
      const linkedMeeting = Array.isArray(
        (raceBeforeUpdate as any).meetings,
      )
        ? (raceBeforeUpdate as any).meetings[0]
        : (raceBeforeUpdate as any).meetings;

      try {
        if (linkedMeeting?.calculator_released_at) {
          const refreshResult =
            await refreshReleasedCalculatorSnapshotForRace(
              raceId,
            );

          if (!refreshResult.refreshed) {
            throw new Error(
              `Calculator snapshot refresh was not completed: ${refreshResult.reason}`,
            );
          }
        } else {
          await saveCalculatorPredictionsForRace(
            raceId,
            {
              writeReason: "initial_publish",
            },
          );
        }
      } catch (snapshotError) {
        console.error(
          "Republished race Calculator snapshot failed:",
          {
            raceId,
            meetingId:
              Number(
                raceBeforeUpdate.meeting_id || 0,
              ) || null,
            meetingReleased: Boolean(
              linkedMeeting?.calculator_released_at,
            ),
            error: snapshotError,
          },
        );

        return {
          success: false,
          error:
            "The race was published, but SmartPunt could not rebuild its Calculator prediction. Do not result this race until the snapshot is repaired.",
        };
      }
    }

    revalidatePath("/admin/race-builder");
    revalidatePath("/current-races");
    revalidatePath("/race-archive");
    revalidatePath("/admin/calculator");
    revalidatePath(
      "/smartpunt-calculator-live-picks",
    );
    revalidatePath("/subscriber-dashboard");
    revalidatePath("/");

    return {
      success: true,
      error: null,
    };
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error
          ? error.message
          : "Failed to update race status.",
    };
  }
}
export async function publishMeetingRacesAction(
  formData: FormData,
): Promise<ActionResult> {
  try {
    await requireRacingAdmin();

    const supabase = await createClient();
    const meetingId = Number(formData.get("meeting_id"));

    if (!meetingId) {
      return { success: false, error: "Meeting is required." };
    }

    const { data: races, error: racesError } = await supabase
      .from("races")
      .select("id,status")
      .eq("meeting_id", meetingId);

    if (racesError) {
      return { success: false, error: racesError.message };
    }

    const draftRaces = (races || []).filter((race) => race.status === "draft");

    if (!draftRaces.length) {
      return {
        success: false,
        error: "No draft races found for this meeting.",
      };
    }

    await assertManualMaintenanceClear(
      null,
      meetingId,
    );

    const raceIds = draftRaces.map((race) => race.id);
    const now = new Date().toISOString();

    const { error: updateError } = await supabase
      .from("races")
      .update({
        status: "published",
        published_at: now,
        updated_at: now,
      })
      .in("id", raceIds);

    if (updateError) {
      return { success: false, error: updateError.message };
    }

    const snapshotResults = await Promise.allSettled(
      raceIds.map(async (raceId) => {
        const {
          data: meeting,
          error: meetingError,
        } = await supabase
          .from("meetings")
          .select("id, calculator_released_at")
          .eq("id", meetingId)
          .single();

        if (meetingError || !meeting) {
          throw new Error(
            meetingError?.message ||
              "Meeting release status could not be verified.",
          );
        }

        if (meeting.calculator_released_at) {
          const refreshResult =
            await refreshReleasedCalculatorSnapshotForRace(
              raceId,
            );

          if (!refreshResult.refreshed) {
            throw new Error(
              `Calculator snapshot refresh was not completed: ${refreshResult.reason}`,
            );
          }
        } else {
          await saveCalculatorPredictionsForRace(
            raceId,
            {
              writeReason: "initial_publish",
            },
          );
        }
      }),
    );

    const failedRaceIds: number[] = [];

    snapshotResults.forEach((result, index) => {
      if (result.status === "rejected") {
        failedRaceIds.push(Number(raceIds[index]));

        console.error(
          "[SmartPunt Meeting Publish Snapshot Failed]",
          {
            meetingId,
            raceId: raceIds[index],
            error: result.reason,
          },
        );
      }
    });

    revalidatePath("/admin/race-builder");
    revalidatePath("/current-races");
    revalidatePath("/race-archive");
    revalidatePath("/admin/calculator");
    revalidatePath(
      "/smartpunt-calculator-live-picks",
    );
    revalidatePath("/subscriber-dashboard");
    revalidatePath("/");

    if (failedRaceIds.length > 0) {
      return {
        success: false,
        error:
          `The races were published, but ${failedRaceIds.length} Calculator snapshot(s) failed. ` +
          `Race IDs: ${failedRaceIds.join(", ")}. ` +
          "Do not result these races until their predictions have been repaired.",
      };
    }

    return { success: true, error: null };
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error
          ? error.message
          : "Failed to publish meeting races.",
    };
  }
}
export async function abandonMeetingAction(
  formData: FormData,
): Promise<void> {
  try {
    await requireRacingAdmin();

    const meetingId = Number(formData.get("meeting_id"));
    const reason =
      String(formData.get("abandonment_reason") ?? "Meeting abandoned.").trim() ||
      "Meeting abandoned.";

    if (!meetingId) {
      throw new Error("Meeting is required.");
    }

    const now = new Date().toISOString();

    const races = (await serviceRoleSelect(
      `races?meeting_id=eq.${meetingId}&select=id,status`,
    )) as Array<{ id: number; status: string | null }> | null;

    const raceIds = (races || [])
      .map((race) => Number(race.id))
      .filter(Boolean);

    if (!raceIds.length) {
      throw new Error("No races found for this meeting.");
    }

    const runners = (await serviceRoleSelect(
      `race_runners?race_id=${buildInFilter(raceIds)}&select=id`,
    )) as Array<{ id: number }> | null;

    const runnerIds = (runners || [])
      .map((runner) => Number(runner.id))
      .filter(Boolean);

    await serviceRolePatch(`meetings?id=eq.${meetingId}`, {
      abandoned_at: now,
      abandonment_reason: reason,
    });

    await serviceRolePatch(`races?id=${buildInFilter(raceIds)}`, {
      status: "closed",
      abandoned_at: now,
      abandonment_reason: reason,
      updated_at: now,
    });

    if (runnerIds.length > 0) {
      await serviceRolePatch(`race_runners?id=${buildInFilter(runnerIds)}`, {
        finishing_position: null,
        starting_price: null,
        won: false,
        placed: false,
        settled_at: now,
        updated_at: now,
      });
    }

    await serviceRolePatch(`suggested_tips?race_id=${buildInFilter(raceIds)}`, {
      finishing_position: null,
      successful: null,
      result_comment: reason,
      settled_at: now,
      updated_at: now,
    });

    await serviceRolePatch(
      `smartpunt_calculator_tips?race_id=${buildInFilter(raceIds)}`,
      {
        status: "voided",
        voided: true,
        void_reason: reason,
        finishing_position: null,
        won: null,
        placed: null,
        settled_at: now,
        updated_at: now,
      },
    );

    await serviceRolePatch(
      `user_bets?race_id=${buildInFilter(raceIds)}&settled_at=is.null`,
      {
        voided: true,
        void_reason: reason,
        finishing_position: null,
        won: null,
        placed: null,
        return_points: null,
        profit_loss_points: 0,
        settled_at: now,
        updated_at: now,
      },
    );

    revalidatePath("/");
    revalidatePath("/current-races");
    revalidatePath("/race-archive");
    revalidatePath("/my-active-tips");
    revalidatePath("/my-resulted-tips");
    revalidatePath("/admin/calculator");
    revalidatePath("/admin/calculator-report");

    return;
  } catch (error) {
    console.error("Failed to abandon meeting:", error);
    return;
  }
}
export async function abandonRaceAction(
  formData: FormData,
): Promise<ActionResult> {
  try {
    await requireRacingAdmin();

    const raceId = Number(formData.get("race_id"));
    const reason =
      String(formData.get("abandonment_reason") ?? "Race abandoned.").trim() ||
      "Race abandoned.";

    if (!raceId) {
      return { success: false, error: "Race is required." };
    }

    const now = new Date().toISOString();

    const runners = (await serviceRoleSelect(
      `race_runners?race_id=eq.${raceId}&select=id`,
    )) as Array<{ id: number }> | null;

    const runnerIds = (runners || [])
      .map((runner) => Number(runner.id))
      .filter(Boolean);

    await serviceRolePatch(`races?id=eq.${raceId}`, {
      status: "closed",
      abandoned_at: now,
      abandonment_reason: reason,
      updated_at: now,
    });

    if (runnerIds.length > 0) {
      await serviceRolePatch(`race_runners?id=${buildInFilter(runnerIds)}`, {
        finishing_position: null,
        starting_price: null,
        won: false,
        placed: false,
        settled_at: now,
        updated_at: now,
      });
    }

    await serviceRolePatch(`suggested_tips?race_id=eq.${raceId}`, {
      finishing_position: null,
      successful: null,
      result_comment: reason,
      settled_at: now,
      updated_at: now,
    });

    await serviceRolePatch(`smartpunt_calculator_tips?race_id=eq.${raceId}`, {
      status: "voided",
      voided: true,
      void_reason: reason,
      finishing_position: null,
      won: null,
      placed: null,
      settled_at: now,
      updated_at: now,
    });

    await serviceRolePatch(
      `user_bets?race_id=eq.${raceId}&settled_at=is.null`,
      {
        voided: true,
        void_reason: reason,
        finishing_position: null,
        won: null,
        placed: null,
        return_points: null,
        profit_loss_points: 0,
        settled_at: now,
        updated_at: now,
      },
    );

    revalidatePath("/");
    revalidatePath("/current-races");
    revalidatePath("/race-archive");
    revalidatePath("/my-active-tips");
    revalidatePath("/my-resulted-tips");
    revalidatePath("/admin/calculator");
    revalidatePath("/admin/calculator-report");

    return { success: true, error: null };
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error ? error.message : "Failed to abandon race.",
    };
  }
}
export async function deleteRaceAction(
  formData: FormData,
): Promise<ActionResult> {
  try {
    await requireRacingAdmin();

    const raceId = Number(formData.get("race_id"));

    if (!raceId) {
      return { success: false, error: "Race is required." };
    }

    const pfDeletionBlockReason =
      await getPuntingFormDeletionBlockReason(
        "race",
        raceId,
      );

    if (pfDeletionBlockReason) {
      return {
        success: false,
        error: pfDeletionBlockReason,
      };
    }

    const deletionBlockReason =
      await getRaceDeletionBlockReason([
        raceId,
      ]);

    if (deletionBlockReason) {
      return {
        success: false,
        error: deletionBlockReason,
      };
    }

    await protectedDelete("race", raceId);

    revalidatePath("/admin/race-builder");
    revalidatePath("/current-races");
    revalidatePath("/race-archive");
    revalidatePath("/");
    revalidatePath("/resulted-tips");
    revalidatePath("/my-resulted-tips");

    return { success: true, error: null };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : "Failed to delete race.",
    };
  }
}

export async function createRaceRunnerAction(
  formData: FormData,
): Promise<ActionResult> {
  try {
    const profile = await requireRacingAdmin();
    const supabase = await createClient();

    const raceId = Number(formData.get("race_id"));
    const selectedHorseIdRaw = String(
      formData.get("selected_horse_id") ?? "",
    ).trim();
    const horseNameRaw = String(formData.get("horse_name") ?? "").trim();
    const jockeyName = String(formData.get("jockey_name") ?? "").trim();
    const trainerName = String(formData.get("trainer_name") ?? "").trim();
    const runnerNumberRaw = String(formData.get("runner_number") ?? "").trim();
    const barrierRaw = String(formData.get("barrier") ?? "").trim();
    const marketPriceRaw = String(formData.get("market_price") ?? "").trim();
    const weightKgRaw = String(formData.get("weight_kg") ?? "").trim();
    const isApprenticeRaw = String(formData.get("is_apprentice") ?? "").trim();
    const apprenticeClaimRaw = String(
      formData.get("apprentice_claim_kg") ?? "",
    ).trim();
    const formLast6 = String(formData.get("form_last_6") ?? "").trim();
    const trackFormLast6 = String(
      formData.get("track_form_last_6") ?? "",
    ).trim();
    const distanceFormLast6 = String(
      formData.get("distance_form_last_6") ?? "",
    ).trim();

    if (!raceId) {
      return { success: false, error: "Race is required." };
    }

    if (!selectedHorseIdRaw && !horseNameRaw) {
      return { success: false, error: "Select or enter a horse first." };
    }

    let horseId = selectedHorseIdRaw ? Number(selectedHorseIdRaw) : 0;
    let horseMasterFormLast6: string | null = null;
    let horseMasterTrackFormLast6: string | null = null;
    let horseMasterDistanceFormLast6: string | null = null;

if (horseId) {
  const { data: selectedHorse, error: selectedHorseError } = await supabase
    .from("horses")
    .select(
      "id, horse_name, normalised_name, form_last_6, track_form_last_6, distance_form_last_6",
    )
    .eq("id", horseId)
    .maybeSingle();

  if (selectedHorseError) {
    return { success: false, error: selectedHorseError.message };
  }

  if (!selectedHorse?.id) {
    return { success: false, error: "Selected horse could not be found." };
  }

  const storedHorseName = String(selectedHorse.horse_name || "").trim();
  const storedNormalisedName = String(
    selectedHorse.normalised_name || "",
  ).trim();
  const expectedNormalisedName =
    normaliseHorseName(storedHorseName);

  if (
    !storedHorseName ||
    !storedNormalisedName ||
    expectedNormalisedName !== storedNormalisedName
  ) {
    return {
      success: false,
      error:
        `Horse identity mismatch detected for horse ID ${selectedHorse.id}. ` +
        `Stored name "${storedHorseName || "Unknown"}" resolves to ` +
        `"${expectedNormalisedName || "empty"}", but the master record contains ` +
        `"${storedNormalisedName || "empty"}". Runner creation stopped to protect horse history.`,
    };
  }

  horseMasterFormLast6 = selectedHorse.form_last_6 || null;
  horseMasterTrackFormLast6 = selectedHorse.track_form_last_6 || null;
  horseMasterDistanceFormLast6 = selectedHorse.distance_form_last_6 || null;
}

    if (!horseId) {
      const normalisedName = normaliseHorseName(horseNameRaw);

      if (!normalisedName) {
        return { success: false, error: "Horse name is required." };
      }

const { data: existingHorse, error: existingHorseError } = await supabase
  .from("horses")
  .select(
    "id, horse_name, normalised_name, form_last_6, track_form_last_6, distance_form_last_6",
  )
  .eq("normalised_name", normalisedName)
  .maybeSingle();

if (existingHorseError) {
  return { success: false, error: existingHorseError.message };
}

if (existingHorse?.id) {
  const storedHorseName = String(existingHorse.horse_name || "").trim();
  const storedNormalisedName = String(
    existingHorse.normalised_name || "",
  ).trim();
  const expectedNormalisedName =
    normaliseHorseName(storedHorseName);

  if (
    !storedHorseName ||
    !storedNormalisedName ||
    expectedNormalisedName !== storedNormalisedName
  ) {
    return {
      success: false,
      error:
        `Horse identity mismatch detected for "${horseNameRaw}". ` +
        `Existing horse ID ${existingHorse.id} is stored as ` +
        `"${storedHorseName || "Unknown"}" with normalised name ` +
        `"${storedNormalisedName || "empty"}". Runner creation stopped to protect horse history.`,
    };
  }

  horseId = existingHorse.id;
  horseMasterFormLast6 = existingHorse.form_last_6 || null;
  horseMasterTrackFormLast6 = existingHorse.track_form_last_6 || null;
  horseMasterDistanceFormLast6 =
    existingHorse.distance_form_last_6 || null;
} else {
        const seededFormLast6 = formLast6
          ? normaliseImportedForm(formLast6)
          : null;
        const seededTrackFormLast6 = trackFormLast6 || null;
        const seededDistanceFormLast6 = distanceFormLast6 || null;

        const { data: insertedHorse, error: insertHorseError } = await supabase
          .from("horses")
          .insert({
            horse_name: horseNameRaw.replace(/\s+/g, " ").trim(),
            normalised_name: normalisedName,

            form_last_6: seededFormLast6,
            track_form_last_6: seededTrackFormLast6,
            distance_form_last_6: seededDistanceFormLast6,

            updated_at: new Date().toISOString(),
          })
          .select("id, form_last_6, track_form_last_6, distance_form_last_6")
          .single();

        if (insertHorseError) {
          if (insertHorseError.code === "23505") {
            const { data: retryHorse, error: retryHorseError } = await supabase
              .from("horses")
              .select("id, form_last_6, track_form_last_6, distance_form_last_6")
              .eq("normalised_name", normalisedName)
              .maybeSingle();

            if (retryHorseError || !retryHorse?.id) {
              return {
                success: false,
                error:
                  retryHorseError?.message || "Unable to match existing horse.",
              };
            }

            horseId = retryHorse.id;
            horseMasterFormLast6 = retryHorse.form_last_6 || null;
            horseMasterTrackFormLast6 = retryHorse.track_form_last_6 || null;
            horseMasterDistanceFormLast6 =
              retryHorse.distance_form_last_6 || null;
          } else {
            return { success: false, error: insertHorseError.message };
          }
        } else {
          horseId = insertedHorse.id;
          horseMasterFormLast6 = insertedHorse.form_last_6 || null;
          horseMasterTrackFormLast6 = insertedHorse.track_form_last_6 || null;
          horseMasterDistanceFormLast6 =
            insertedHorse.distance_form_last_6 || null;
        }
      }
    }
const runnerNumberValue = runnerNumberRaw ? Number(runnerNumberRaw) : null;
    const barrierValue = barrierRaw ? Number(barrierRaw) : null;
    const marketPriceValue = marketPriceRaw ? Number(marketPriceRaw) : null;
    const weightKgValue = weightKgRaw ? Number(weightKgRaw) : null;
    const isApprentice =
      isApprenticeRaw === "true"
        ? true
        : isApprenticeRaw === "false"
          ? false
          : null;
    const apprenticeClaimValue = apprenticeClaimRaw
      ? Number(apprenticeClaimRaw)
      : null;

    const { error } = await supabase.from("race_runners").insert({
      race_id: raceId,
      horse_id: horseId,
      runner_number:
  runnerNumberValue !== null && !Number.isNaN(runnerNumberValue)
    ? runnerNumberValue
    : null,
      jockey_name: jockeyName || null,
      trainer_name: trainerName || null,
      barrier:
        barrierValue && !Number.isNaN(barrierValue) ? barrierValue : null,
      market_price:
        marketPriceValue !== null && !Number.isNaN(marketPriceValue)
          ? marketPriceValue
          : null,
      weight_kg:
        weightKgValue !== null && !Number.isNaN(weightKgValue)
          ? weightKgValue
          : null,
      is_apprentice: isApprentice,
      apprentice_claim_kg:
        apprenticeClaimValue !== null && !Number.isNaN(apprenticeClaimValue)
          ? apprenticeClaimValue
          : null,
form_last_6:
  formLast6
    ? normaliseImportedForm(formLast6)
    : horseMasterFormLast6,

track_form_last_6:
  trackFormLast6 ||
  horseMasterTrackFormLast6 ||
  null,

distance_form_last_6:
  distanceFormLast6 ||
  horseMasterDistanceFormLast6 ||
  null,
scratched: false,
      created_by: profile.id,
      updated_at: new Date().toISOString(),
    });

    if (error) {
      if (error.code === "23505") {
        return {
          success: false,
          error: "That horse is already loaded into this race.",
        };
      }
      return { success: false, error: error.message };
    }

    const { data: linkedRace, error: linkedRaceError } =
      await supabase
        .from("races")
        .select("meeting_id")
        .eq("id", raceId)
        .maybeSingle();

    if (linkedRaceError) {
      return {
        success: false,
        error: linkedRaceError.message,
      };
    }

    /*
     * A changed field invalidates the released Calculator view.
     * The meeting must be reviewed and started again before
     * subscribers receive updated predictions.
     */
    if (linkedRace?.meeting_id) {
      const { error: releaseResetError } =
        await supabase
          .from("meetings")
          .update({
            calculator_released_at: null,
            updated_at: new Date().toISOString(),
          })
          .eq(
            "id",
            Number(linkedRace.meeting_id),
          );

      if (releaseResetError) {
        return {
          success: false,
          error: releaseResetError.message,
        };
      }
    }

    revalidatePath("/admin/race-builder");
    revalidatePath("/current-races");
    revalidatePath("/admin/horses");
    revalidatePath("/admin/calculator");
    revalidatePath("/subscriber-dashboard");
    revalidatePath(
      "/smartpunt-calculator-live-picks",
    );
    revalidatePath(
      "/admin/power-rating-race-card",
    );
    revalidatePath("/");

    return {
      success: true,
      error: null,
    };
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error ? error.message : "Failed to create runner.",
    };
  }
}

export async function createRaceRunnersBulkAction(
  formData: FormData,
): Promise<ActionResult> {
  try {
    const profile = await requireRacingAdmin();
    const supabase = await createClient();

    const raceId = Number(formData.get("race_id"));
    const runnersJson = String(formData.get("runners_json") ?? "");

    if (!raceId) {
      return { success: false, error: "Race is required." };
    }

    let importedRunners: Array<{
      horse_name?: string;
      runner_number?: number | string | null;
      jockey_name?: string;
      trainer_name?: string;
      barrier?: string;
      market_price?: string;
      weight_kg?: string;
      is_apprentice?: boolean;
      apprentice_claim_kg?: string;
form_last_6?: string;
track_form_last_6?: string;
distance_form_last_6?: string;
good_track_record?: string;
soft_track_record?: string;
heavy_track_record?: string;
synthetic_track_record?: string;
prize_money?: string;
is_scratched?: boolean;
    }> = [];

    try {
      importedRunners = JSON.parse(runnersJson);
    } catch {
      return { success: false, error: "Imported runners could not be read." };
    }

    if (!Array.isArray(importedRunners) || !importedRunners.length) {
      return { success: false, error: "No imported runners were supplied." };
    }

    const cleanedRunners = importedRunners
      .map((runner) => {
        const horseName = String(runner.horse_name || "")
          .replace(/\s+/g, " ")
          .trim();
        const normalisedName = normaliseHorseName(horseName);

        return {
          ...runner,
          horse_name: horseName,
          normalised_name: normalisedName,
        };
      })
      .filter((runner) => runner.horse_name && runner.normalised_name);

    if (!cleanedRunners.length) {
      return { success: false, error: "No valid horse names were found." };
    }

    const seenNames = new Set<string>();
    const duplicateNames = new Set<string>();

    for (const runner of cleanedRunners) {
      if (seenNames.has(runner.normalised_name)) {
        duplicateNames.add(runner.horse_name);
      }
      seenNames.add(runner.normalised_name);
    }

    if (duplicateNames.size > 0) {
      return {
        success: false,
        error: `Duplicate horse in import: ${Array.from(duplicateNames).join(", ")}`,
      };
    }

    const normalisedNames = Array.from(seenNames);

    const { data: existingHorses, error: existingHorsesError } = await supabase
      .from("horses")
.select(
  "id, horse_name, normalised_name, form_last_6, track_form_last_6, distance_form_last_6, good_track_record, soft_track_record, heavy_track_record, synthetic_track_record, career_prize_money",
)
      .in("normalised_name", normalisedNames);

if (existingHorsesError) {
  return { success: false, error: existingHorsesError.message };
}

/*
 * HORSE IDENTITY INTEGRITY GUARD
 *
 * A horse master record must always agree with itself:
 *
 *   normaliseHorseName(horse_name) === normalised_name
 *
 * If these values disagree, the record may have suffered historical
 * identity corruption. Never silently attach a new runner to that row.
 *
 * Example of the corruption this protects against:
 *
 *   horse_name      = "Stirrup Cup"
 *   normalised_name = "beast mode"
 *
 * In that situation importing "Beast Mode" would otherwise match the
 * corrupted row by normalised_name and attach the wrong horse identity.
 */
for (const horse of existingHorses || []) {
  const storedHorseName = String((horse as any).horse_name || "").trim();
  const storedNormalisedName = String(
    (horse as any).normalised_name || "",
  ).trim();
  const expectedNormalisedName =
    normaliseHorseName(storedHorseName);

  if (
    !storedHorseName ||
    !storedNormalisedName ||
    expectedNormalisedName !== storedNormalisedName
  ) {
    const importedRunner = cleanedRunners.find(
      (runner) =>
        runner.normalised_name === storedNormalisedName,
    );

    return {
      success: false,
      error:
        `Horse identity mismatch detected${importedRunner?.horse_name ? ` for "${importedRunner.horse_name}"` : ""}. ` +
        `Existing horse ID ${(horse as any).id} is stored as ` +
        `"${storedHorseName || "Unknown"}" with normalised name ` +
        `"${storedNormalisedName || "empty"}". Import stopped to protect horse history.`,
    };
  }
}

const horsesByNormalisedName = new Map<
  string,
  {
    id: number;
    form_last_6: string | null;
    track_form_last_6: string | null;
distance_form_last_6: string | null;
good_track_record: string | null;
soft_track_record: string | null;
heavy_track_record: string | null;
synthetic_track_record: string | null;
career_prize_money: number | null;
  }
>();

    for (const horse of existingHorses || []) {
horsesByNormalisedName.set(String((horse as any).normalised_name), {
  id: Number((horse as any).id),
  form_last_6: (horse as any).form_last_6 || null,
  track_form_last_6: (horse as any).track_form_last_6 || null,
distance_form_last_6: (horse as any).distance_form_last_6 || null,
good_track_record: (horse as any).good_track_record || null,
soft_track_record: (horse as any).soft_track_record || null,
heavy_track_record: (horse as any).heavy_track_record || null,
synthetic_track_record:
  (horse as any).synthetic_track_record || null,
career_prize_money:
    (horse as any).career_prize_money !== null &&
    (horse as any).career_prize_money !== undefined
      ? Number((horse as any).career_prize_money)
      : null,
});
    }

    const missingHorseRows = cleanedRunners
      .filter((runner) => !horsesByNormalisedName.has(runner.normalised_name))
      .map((runner) => ({
        horse_name: runner.horse_name,
        normalised_name: runner.normalised_name,
        form_last_6: runner.form_last_6
          ? normaliseImportedForm(String(runner.form_last_6))
          : null,
track_form_last_6: runner.track_form_last_6 || null,
distance_form_last_6: runner.distance_form_last_6 || null,
good_track_record: runner.good_track_record || null,
soft_track_record: runner.soft_track_record || null,
heavy_track_record: runner.heavy_track_record || null,
synthetic_track_record: runner.synthetic_track_record || null,
career_prize_money: parseImportedPrizeMoney(runner.prize_money),
        updated_at: new Date().toISOString(),
      }));

    if (missingHorseRows.length > 0) {
      const { data: insertedHorses, error: insertedHorsesError } = await supabase
        .from("horses")
        .insert(missingHorseRows)
        .select(
          "id, normalised_name, form_last_6, track_form_last_6, distance_form_last_6, career_prize_money",
        );

      if (insertedHorsesError && insertedHorsesError.code !== "23505") {
        return { success: false, error: insertedHorsesError.message };
      }

      if (insertedHorsesError?.code === "23505") {
const { data: retryHorses, error: retryHorsesError } = await supabase
  .from("horses")
  .select(
    "id, horse_name, normalised_name, form_last_6, track_form_last_6, distance_form_last_6, good_track_record, soft_track_record, heavy_track_record, synthetic_track_record, career_prize_money",
  )
  .in("normalised_name", normalisedNames);

if (retryHorsesError) {
  return { success: false, error: retryHorsesError.message };
}

for (const horse of retryHorses || []) {
  const storedHorseName = String((horse as any).horse_name || "").trim();
  const storedNormalisedName = String(
    (horse as any).normalised_name || "",
  ).trim();
  const expectedNormalisedName =
    normaliseHorseName(storedHorseName);

  if (
    !storedHorseName ||
    !storedNormalisedName ||
    expectedNormalisedName !== storedNormalisedName
  ) {
    return {
      success: false,
      error:
        `Horse identity mismatch detected for horse ID ${(horse as any).id}. ` +
        `Stored name "${storedHorseName || "Unknown"}" resolves to ` +
        `"${expectedNormalisedName || "empty"}", but the master record contains ` +
        `"${storedNormalisedName || "empty"}". Import stopped to protect horse history.`,
    };
  }

  horsesByNormalisedName.set(String((horse as any).normalised_name), {
            id: Number((horse as any).id),
            form_last_6: (horse as any).form_last_6 || null,
            track_form_last_6: (horse as any).track_form_last_6 || null,
distance_form_last_6: (horse as any).distance_form_last_6 || null,
good_track_record: (horse as any).good_track_record || null,
soft_track_record: (horse as any).soft_track_record || null,
heavy_track_record: (horse as any).heavy_track_record || null,
synthetic_track_record:
  (horse as any).synthetic_track_record || null,
career_prize_money:
              (horse as any).career_prize_money !== null &&
              (horse as any).career_prize_money !== undefined
                ? Number((horse as any).career_prize_money)
                : null,
          });
        }
      } else {
        for (const horse of insertedHorses || []) {
          horsesByNormalisedName.set(String((horse as any).normalised_name), {
            id: Number((horse as any).id),
            form_last_6: (horse as any).form_last_6 || null,
            track_form_last_6: (horse as any).track_form_last_6 || null,
distance_form_last_6: (horse as any).distance_form_last_6 || null,
good_track_record: (horse as any).good_track_record || null,
soft_track_record: (horse as any).soft_track_record || null,
heavy_track_record: (horse as any).heavy_track_record || null,
synthetic_track_record:
  (horse as any).synthetic_track_record || null,
career_prize_money:
              (horse as any).career_prize_money !== null &&
              (horse as any).career_prize_money !== undefined
                ? Number((horse as any).career_prize_money)
                : null,
          });
        }
      }
    }
    await Promise.all(
      cleanedRunners.map(async (runner) => {
        const horse = horsesByNormalisedName.get(runner.normalised_name);
        const prizeMoney = parseImportedPrizeMoney(runner.prize_money);

        if (!horse?.id || prizeMoney === null) return;

        if (
          horse.career_prize_money !== null &&
          Number(horse.career_prize_money) === Number(prizeMoney)
        ) {
          return;
        }

        const { error: prizeUpdateError } = await supabase
          .from("horses")
          .update({
            career_prize_money: prizeMoney,
            updated_at: new Date().toISOString(),
          })
          .eq("id", horse.id);

        if (prizeUpdateError) {
          throw new Error(prizeUpdateError.message);
        }

        horse.career_prize_money = prizeMoney;
      }),
    );
    await Promise.all(
  cleanedRunners.map(async (runner) => {
    const horse = horsesByNormalisedName.get(runner.normalised_name);

    if (!horse?.id) return;

    const conditionUpdates: Record<string, string> = {};

    const goodRecord = String(
      runner.good_track_record || "",
    ).trim();

    const softRecord = String(
      runner.soft_track_record || "",
    ).trim();

    const heavyRecord = String(
      runner.heavy_track_record || "",
    ).trim();

    const syntheticRecord = String(
      runner.synthetic_track_record || "",
    ).trim();

    if (goodRecord) {
      conditionUpdates.good_track_record = goodRecord;
    }

    if (softRecord) {
      conditionUpdates.soft_track_record = softRecord;
    }

    if (heavyRecord) {
      conditionUpdates.heavy_track_record = heavyRecord;
    }

    if (syntheticRecord) {
      conditionUpdates.synthetic_track_record = syntheticRecord;
    }

    if (!Object.keys(conditionUpdates).length) {
      return;
    }

    const { error: conditionUpdateError } = await supabase
      .from("horses")
      .update({
        ...conditionUpdates,
        updated_at: new Date().toISOString(),
      })
      .eq("id", horse.id);

    if (conditionUpdateError) {
      throw new Error(conditionUpdateError.message);
    }

    if (goodRecord) {
      horse.good_track_record = goodRecord;
    }

    if (softRecord) {
      horse.soft_track_record = softRecord;
    }

    if (heavyRecord) {
      horse.heavy_track_record = heavyRecord;
    }

    if (syntheticRecord) {
      horse.synthetic_track_record = syntheticRecord;
    }
  }),
);

    await Promise.all(
      cleanedRunners.map(async (runner) => {
        const horse = horsesByNormalisedName.get(runner.normalised_name);

        if (!horse?.id) return;

        const importedFormLast6 = String(
          runner.form_last_6 || "",
        ).trim();

        const importedTrackFormLast6 = String(
          runner.track_form_last_6 || "",
        ).trim();

        const importedDistanceFormLast6 = String(
          runner.distance_form_last_6 || "",
        ).trim();

        const formUpdates: Record<string, string> = {};

        if (importedFormLast6) {
          formUpdates.form_last_6 =
            normaliseImportedForm(importedFormLast6);
        }

        if (importedTrackFormLast6) {
          formUpdates.track_form_last_6 =
            importedTrackFormLast6;
        }

        if (importedDistanceFormLast6) {
          formUpdates.distance_form_last_6 =
            importedDistanceFormLast6;
        }

        if (!Object.keys(formUpdates).length) {
          return;
        }

        const { error: formUpdateError } = await supabase
          .from("horses")
          .update({
            ...formUpdates,
            updated_at: new Date().toISOString(),
          })
          .eq("id", horse.id);

        if (formUpdateError) {
          throw new Error(formUpdateError.message);
        }

        if (formUpdates.form_last_6) {
          horse.form_last_6 = formUpdates.form_last_6;
        }

        if (formUpdates.track_form_last_6) {
          horse.track_form_last_6 =
            formUpdates.track_form_last_6;
        }

        if (formUpdates.distance_form_last_6) {
          horse.distance_form_last_6 =
            formUpdates.distance_form_last_6;
        }
      }),
    );

    const horseIds = cleanedRunners
      .map((runner) => horsesByNormalisedName.get(runner.normalised_name)?.id)
      .filter((id): id is number => Boolean(id));

    if (horseIds.length !== cleanedRunners.length) {
      return {
        success: false,
        error: "One or more imported horses could not be matched or created.",
      };
    }

    const { data: existingRaceRunners, error: existingRaceRunnersError } =
      await supabase
        .from("race_runners")
        .select("horse_id, horses(horse_name)")
        .eq("race_id", raceId)
        .in("horse_id", horseIds);

    if (existingRaceRunnersError) {
      return { success: false, error: existingRaceRunnersError.message };
    }

    if ((existingRaceRunners || []).length > 0) {
      const duplicateHorseNames = (existingRaceRunners || []).map((runner: any) => {
        const horse = Array.isArray(runner.horses)
          ? runner.horses[0]
          : runner.horses;
        return horse?.horse_name || `Horse ${runner.horse_id}`;
      });

      return {
        success: false,
        error: `Already loaded into this race: ${duplicateHorseNames.join(", ")}`,
      };
    }

    const now = new Date().toISOString();

    const runnerRows = cleanedRunners.map((runner) => {
      const horse = horsesByNormalisedName.get(runner.normalised_name);
      const barrierValue = runner.barrier ? Number(runner.barrier) : null;
      const marketPriceValue = runner.market_price
        ? Number(runner.market_price)
        : null;
      const weightKgValue = runner.weight_kg ? Number(runner.weight_kg) : null;
      const apprenticeClaimValue = runner.apprentice_claim_kg
        ? Number(runner.apprentice_claim_kg)
        : null;

      return {
        race_id: raceId,
        horse_id: horse?.id,
runner_number:
  String(runner.runner_number ?? "").trim() !== "" &&
  !Number.isNaN(Number(runner.runner_number))
    ? Number(runner.runner_number)
    : null,
        jockey_name: runner.jockey_name || null,
        trainer_name: runner.trainer_name || null,
        barrier:
          barrierValue !== null && !Number.isNaN(barrierValue)
            ? barrierValue
            : null,
        market_price:
          marketPriceValue !== null && !Number.isNaN(marketPriceValue)
            ? marketPriceValue
            : null,
        weight_kg:
          weightKgValue !== null && !Number.isNaN(weightKgValue)
            ? weightKgValue
            : null,
        is_apprentice:
          typeof runner.is_apprentice === "boolean"
            ? runner.is_apprentice
            : null,
        apprentice_claim_kg:
          apprenticeClaimValue !== null && !Number.isNaN(apprenticeClaimValue)
            ? apprenticeClaimValue
            : null,
        form_last_6: horse?.form_last_6 || null,
        track_form_last_6:
          String(runner.track_form_last_6 || "").trim() || null,
        distance_form_last_6:
          String(runner.distance_form_last_6 || "").trim() || null,

        import_good_record:
          String(runner.good_track_record || "").trim() || null,
        import_soft_record:
          String(runner.soft_track_record || "").trim() || null,
        import_heavy_record:
          String(runner.heavy_track_record || "").trim() || null,
        import_synthetic_record:
          String(runner.synthetic_track_record || "").trim() || null,

        scratched: runner.is_scratched === true,
        created_by: profile.id,
        updated_at: now,
      };
    });
    const { error: insertRunnersError } = await supabase
      .from("race_runners")
      .insert(runnerRows);

    if (insertRunnersError) {
      if (insertRunnersError.code === "23505") {
        return {
          success: false,
          error: "One or more horses are already loaded into this race.",
        };
      }

      return { success: false, error: insertRunnersError.message };
    }

    revalidatePath("/admin/race-builder");
    revalidatePath("/current-races");
    revalidatePath("/admin/horses");

    return { success: true, error: null };
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error ? error.message : "Failed to import runners.",
    };
  }
}
export async function removeAllRaceRunnersAction(
  formData: FormData,
): Promise<ActionResult> {
  try {
    await requireRacingAdmin();

    const raceId = Number(formData.get("race_id"));

    if (!raceId) {
      return {
        success: false,
        error: "Race is required.",
      };
    }

    const pfDeletionBlockReason =
      await getPuntingFormDeletionBlockReason(
        "race",
        raceId,
      );

    if (pfDeletionBlockReason) {
      return {
        success: false,
        error: pfDeletionBlockReason,
      };
    }

    /*
     * Load the race first.
     *
     * Draft races are allowed to use the controlled
     * field-rebuild pathway below. Published/closed
     * races continue to use the normal deletion
     * safeguards.
     */
    const raceRows = (await serviceRoleSelect(
      `races?select=id,meeting_id,status&id=eq.${raceId}&limit=1`,
    )) as Array<{
      id: number;
      meeting_id: number | null;
      status: string | null;
    }> | null;

    const race = raceRows?.[0] || null;

    if (!race) {
      return {
        success: false,
        error: "Race could not be found.",
      };
    }

    const runners = (await serviceRoleSelect(
      `race_runners?race_id=eq.${raceId}&select=id,finishing_position`,
    )) as Array<{
      id: number;
      finishing_position: number | null;
    }> | null;

    const runnerIds = (runners || [])
      .map((runner) => Number(runner.id))
      .filter(Boolean);

    /*
     * Normal protection remains unchanged for anything
     * that is not a draft race.
     */
    if (String(race.status || "") !== "draft") {
      const deletionBlockReason =
        await getRunnerDeletionBlockReason(
          runnerIds,
        );

      if (deletionBlockReason) {
        return {
          success: false,
          error: deletionBlockReason,
        };
      }

      await protectedDelete("field", raceId);

      revalidatePath("/admin/race-builder");
      revalidatePath("/current-races");

      return {
        success: true,
        error: null,
      };
    }

    /*
     * DRAFT FIELD REBUILD
     *
     * Draft Calculator/research snapshots are derived
     * data and may safely be regenerated.
     *
     * Real user-facing records remain hard blockers.
     */
    const [
      maverickTips,
      calculatorTips,
      subscriberBets,
    ] = await Promise.all([
      serviceRoleSelect(
        `suggested_tips?select=id&race_id=eq.${raceId}&limit=1`,
      ),

      serviceRoleSelect(
        `smartpunt_calculator_tips?select=id&race_id=eq.${raceId}&limit=1`,
      ),

      serviceRoleSelect(
        `user_bets?select=id&race_id=eq.${raceId}&limit=1`,
      ),
    ]);

    const blockers: string[] = [];

    if (
      Array.isArray(maverickTips) &&
      maverickTips.length > 0
    ) {
      blockers.push("a Maverick tip");
    }

    if (
      Array.isArray(calculatorTips) &&
      calculatorTips.length > 0
    ) {
      blockers.push("a Calculator tip");
    }

    if (
      Array.isArray(subscriberBets) &&
      subscriberBets.length > 0
    ) {
      blockers.push("subscriber bets");
    }

    const hasSavedResult =
      (runners || []).some(
        (runner) =>
          runner.finishing_position !== null &&
          runner.finishing_position !== undefined,
      );

    if (hasSavedResult) {
      blockers.push("saved race results");
    }

    if (blockers.length > 0) {
      return {
        success: false,
        error:
          "This draft field cannot be rebuilt because it is linked to " +
          blockers.join(", ") +
          ". These records must remain intact.",
      };
    }

    /*
     * Atomically clear disposable draft predictions,
     * research data and runners, then reset the
     * meeting's Calculator release.
     */
    await protectedDelete("field", raceId);

    revalidatePath("/admin/race-builder");
    revalidatePath("/current-races");
    revalidatePath("/admin/calculator");
    revalidatePath(
      "/admin/power-rating-race-card",
    );
    revalidatePath(
      "/subscriber-dashboard",
    );
    revalidatePath(
      "/smartpunt-calculator-live-picks",
    );
    revalidatePath("/");

    return {
      success: true,
      error: null,
    };
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error
          ? error.message
          : "Failed to remove race runners.",
    };
  }
}

export async function deleteRaceRunnerAction(
  formData: FormData,
): Promise<ActionResult> {
  try {
    await requireRacingAdmin();

    const runnerId = Number(formData.get("runner_id"));

    if (!runnerId) {
      return { success: false, error: "Runner is required." };
    }

    const pfDeletionBlockReason =
      await getPuntingFormDeletionBlockReason(
        "runner",
        runnerId,
      );

    if (pfDeletionBlockReason) {
      return {
        success: false,
        error: pfDeletionBlockReason,
      };
    }

    const deletionBlockReason =
      await getRunnerDeletionBlockReason([
        runnerId,
      ]);

    if (deletionBlockReason) {
      return {
        success: false,
        error: deletionBlockReason,
      };
    }

    await protectedDelete("runner", runnerId);

    revalidatePath("/admin/race-builder");
    revalidatePath("/current-races");
    revalidatePath("/");
    revalidatePath("/resulted-tips");
    revalidatePath("/my-resulted-tips");

    return { success: true, error: null };
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error ? error.message : "Failed to delete runner.",
    };
  }
}

export async function updateRaceRunnerDetailsAction(
  formData: FormData,
): Promise<ActionResult> {
  try {
    await requireRacingAdmin();
    const supabase = await createClient();

    const runnerId = Number(formData.get("runner_id"));

    if (!runnerId) {
      return { success: false, error: "Runner is required." };
    }

    const jockeyName = String(formData.get("jockey_name") ?? "").trim();
    const trainerName = String(formData.get("trainer_name") ?? "").trim();
    const runnerNumberRaw = String(formData.get("runner_number") ?? "").trim();
    const barrierRaw = String(formData.get("barrier") ?? "").trim();
    const marketPriceRaw = String(formData.get("market_price") ?? "").trim();
    const weightKgRaw = String(formData.get("weight_kg") ?? "").trim();
    const isApprenticeRaw = String(formData.get("is_apprentice") ?? "").trim();
    const apprenticeClaimRaw = String(
      formData.get("apprentice_claim_kg") ?? "",
    ).trim();
    const formLast6 = String(formData.get("form_last_6") ?? "").trim();
    const trackFormLast6 = String(
      formData.get("track_form_last_6") ?? "",
    ).trim();
    const distanceFormLast6 = String(
      formData.get("distance_form_last_6") ?? "",
    ).trim();
const runnerNumberValue = runnerNumberRaw ? Number(runnerNumberRaw) : null;
    const barrierValue = barrierRaw ? Number(barrierRaw) : null;
    const marketPriceValue = marketPriceRaw ? Number(marketPriceRaw) : null;
    const weightKgValue = weightKgRaw ? Number(weightKgRaw) : null;
    const apprenticeClaimValue = apprenticeClaimRaw
      ? Number(apprenticeClaimRaw)
      : null;

    const isApprentice =
      isApprenticeRaw === "true"
        ? true
        : isApprenticeRaw === "false"
          ? false
          : null;

    const { error } = await supabase
      .from("race_runners")
      .update({
        jockey_name: jockeyName || null,
        trainer_name: trainerName || null,
        runner_number:
  runnerNumberValue !== null && !Number.isNaN(runnerNumberValue)
    ? runnerNumberValue
    : null,
        barrier:
          barrierValue !== null && !Number.isNaN(barrierValue)
            ? barrierValue
            : null,
        market_price:
          marketPriceValue !== null && !Number.isNaN(marketPriceValue)
            ? marketPriceValue
            : null,
        weight_kg:
          weightKgValue !== null && !Number.isNaN(weightKgValue)
            ? weightKgValue
            : null,
        is_apprentice: isApprentice,
        apprentice_claim_kg:
          apprenticeClaimValue !== null && !Number.isNaN(apprenticeClaimValue)
            ? apprenticeClaimValue
            : null,
        form_last_6: formLast6 ? normaliseImportedForm(formLast6) : null,
        track_form_last_6: trackFormLast6 || null,
        distance_form_last_6: distanceFormLast6 || null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", runnerId);

    if (error) {
      return { success: false, error: error.message };
    }

    revalidatePath("/current-races");
    revalidatePath("/admin/race-builder");
    revalidatePath("/race-archive");
    revalidatePath("/admin/horses");
    return { success: true, error: null };
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error
          ? error.message
          : "Failed to update runner details.",
    };
  }
}
/*
 * SMARTPUNT PROTECTED MANUAL MAINTENANCE
 *
 * Shared execution helper for manual scratching,
 * bulk scratching and runner reinstatement.
 *
 * This helper is deliberately disabled until
 * the transactional recovery pathway is connected
 * and the database permissions are approved.
 */
async function executeProtectedManualScratching({
  raceId,
  runnerIds,
  scratched,
}: {
  raceId: number;
  runnerIds: number[];
  scratched: boolean;
}) {
  const profile = await requireRacingAdmin();

  if (
    process.env.SMARTPUNT_V1_MANUAL_MAINTENANCE_EXECUTION
      !== "enabled"
  ) {
    return null;
  }

  if (
    !Number.isSafeInteger(raceId) ||
    raceId <= 0
  ) {
    throw new Error("Invalid maintenance race.");
  }

  if (
    !Array.isArray(runnerIds) ||
    runnerIds.length === 0 ||
    runnerIds.some(
      (id) =>
        !Number.isSafeInteger(id) || id <= 0,
    ) ||
    new Set(runnerIds).size !== runnerIds.length
  ) {
    throw new Error("Invalid maintenance runners.");
  }

  if (typeof scratched !== "boolean") {
    throw new Error("Invalid scratching status.");
  }

  if (!scratched && runnerIds.length !== 1) {
    throw new Error(
      "Bulk runner reinstatement is not supported.",
    );
  }

  if (!profile?.id) {
    throw new Error(
      "Authenticated administrator is required.",
    );
  }

  const supabase = await createClient();

  const { data: race, error: raceError } =
    await supabase
      .from("races")
      .select(
        "id, meeting_id, race_number, status, abandoned_at",
      )
      .eq("id", raceId)
      .single();

  if (raceError || !race) {
    throw new Error(
      "Maintenance race could not be verified.",
    );
  }

  if (
    race.abandoned_at ||
    !["draft", "published"].includes(race.status)
  ) {
    throw new Error(
      "This race is not eligible for maintenance.",
    );
  }

  const { data: meeting, error: meetingError } =
    await supabase
      .from("meetings")
      .select("id, meeting_date, abandoned_at")
      .eq("id", race.meeting_id)
      .single();

  if (
    meetingError ||
    !meeting ||
    meeting.abandoned_at
  ) {
    throw new Error(
      "Maintenance meeting could not be verified.",
    );
  }
  const todayPerth = new Intl.DateTimeFormat(
    "sv-SE",
    {
      timeZone: "Australia/Perth",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    },
  ).format(new Date());

  if (String(meeting.meeting_date) > todayPerth) {
    return null;
  }

  if (String(meeting.meeting_date) !== todayPerth) {
    throw new Error(
      "Historical races are not eligible for protected maintenance.",
    );
  }
  const meetingMaps = await serviceRoleSelect(
    `pf_meeting_map?select=pf_meeting_id` +
      `&smartpunt_meeting_id=eq.${Number(meeting.id)}` +
      `&limit=2`,
  );

  const raceMaps = await serviceRoleSelect(
    `pf_race_map?select=pf_race_id,pf_meeting_id` +
      `&smartpunt_race_id=eq.${raceId}` +
      `&limit=2`,
  );
  if (
    Array.isArray(meetingMaps) &&
    meetingMaps.length === 0 &&
    Array.isArray(raceMaps) &&
    raceMaps.length === 0
  ) {
    return null;
  }
  if (
    !Array.isArray(meetingMaps) ||
    meetingMaps.length !== 1 ||
    !Array.isArray(raceMaps) ||
    raceMaps.length !== 1
  ) {
    throw new Error(
      "Protected maintenance requires verified provider mappings.",
    );
  }

  if (
    String(meetingMaps[0].pf_meeting_id) !==
    String(raceMaps[0].pf_meeting_id)
  ) {
    throw new Error(
      "Maintenance provider mappings do not agree.",
    );
  }

  const scheduleInput = {
    raceId,
    meetingDate: String(meeting.meeting_date),
    raceNumber: Number(race.race_number),
    pfMeetingId: meetingMaps[0].pf_meeting_id,
    pfRaceId: raceMaps[0].pf_race_id,
  };

  const schedule =
    await resolvePuntingFormRaceSchedule(
      scheduleInput,
    );

  if (
    schedule.status !== "BEFORE_START" ||
    !schedule.scheduledStartUtc
  ) {
    throw new Error(
      "The race is not verified as being before its scheduled start.",
    );
  }

  const operationKey = crypto.randomUUID();

  const finalSchedule =
    await resolvePuntingFormRaceSchedule(
      scheduleInput,
    );

  if (
    finalSchedule.status !== "BEFORE_START" ||
    finalSchedule.scheduledStartUtc !==
      schedule.scheduledStartUtc ||
    Date.now() >=
      Date.parse(schedule.scheduledStartUtc)
  ) {
    throw new Error(
      "The scheduled race start has changed or passed.",
    );
  }

  let result: any;

  try {
    result = await serviceRoleFetch(
      "rpc/smartpunt_execute_manual_scratching",
      {
        method: "POST",
        body: JSON.stringify({
          p_race_id: raceId,
          p_runner_ids: runnerIds,
          p_scratched: scratched,
          p_operation_key: operationKey,
          p_requested_by: profile.id,
          p_scheduled_start:
            schedule.scheduledStartUtc,
        }),
      },
    );

    if (
      !result ||
      !["APPLIED", "NO_CHANGE"].includes(
        result.status,
      ) ||
      Number(result.race_id) !== raceId ||
      result.calculator_recalculations !== 0
    ) {
      throw new Error(
        "Invalid manual maintenance response.",
      );
    }

    if (result.status === "APPLIED") {
      if (
        result.operation_key !== operationKey ||
        !Number.isSafeInteger(
          Number(result.audit_id),
        ) ||
        Number(result.audit_id) <= 0 ||
        !Number.isSafeInteger(
          result.changed_runners,
        ) ||
        result.changed_runners < 1 ||
        result.changed_runners >
          runnerIds.length ||
        !["pending", "not_required"].includes(
          result.refresh_status,
        )
      ) {
        throw new Error(
          "Manual maintenance response did not reconcile.",
        );
      }
    }
  } catch (error) {
    console.error(
      "[SmartPunt Protected Manual Maintenance]",
      {
        raceId,
        runnerIds,
        operationKey,
        error,
      },
    );

    throw new Error(
      "Manual maintenance could not be confirmed. " +
        "Check the maintenance audit before retrying. " +
        `Operation reference: ${operationKey}`,
    );
  }

  if (
    result.status === "APPLIED" &&
    result.refresh_status === "pending"
  ) {
    try {
      await refreshProtectedManualMaintenance(
        raceId,
        Number(result.audit_id),
        scheduleInput,
        schedule.scheduledStartUtc,
      );
    } catch (error) {
      console.error(
        "[SmartPunt Manual Maintenance Recovery Required]",
        {
          raceId,
          operationKey,
          auditId: result.audit_id,
          error,
        },
      );

      throw new Error(
        "The runner change was saved, but prediction " +
          "refresh could not be confirmed. " +
          "Maintenance recovery is required. " +
          `Operation reference: ${operationKey}`,
      );
    }
  }

  return {
    raceId,
    operationKey,
    status: result.status,
    refreshRequired: false,
    scheduledStartUtc:
      schedule.scheduledStartUtc,
    result,
  };
}

async function refreshProtectedManualMaintenance(
  raceId: number,
  expectedAuditId: number,
  scheduleInput: Parameters<
    typeof resolvePuntingFormRaceSchedule
  >[0],
  expectedStart: string,
) {
  await requireRacingAdmin();

  if (
    process.env.SMARTPUNT_V1_MANUAL_MAINTENANCE_EXECUTION
      !== "enabled"
  ) {
    throw new Error(
      "Protected manual maintenance is disabled.",
    );
  }

  const automationSecret =
    process.env.SMARTPUNT_V1_AUTOMATION_SECRET;

  if (!automationSecret || automationSecret.length < 32) {
    throw new Error(
      "Maintenance calculation configuration is missing.",
    );
  }

  function validatePreparation(preparation: any) {
    if (
      !preparation ||
      preparation.status !== "REFRESH_REQUIRED" ||
      Number(preparation.race_id) !== raceId ||
      preparation.pending_operations !== 1 ||
      !Array.isArray(preparation.audit_ids) ||
      preparation.audit_ids.length !== 1 ||
      Number(preparation.audit_ids[0]) !== expectedAuditId ||
      !Number.isSafeInteger(preparation.active_runners) ||
      preparation.active_runners < 2 ||
      typeof preparation.fingerprint !== "string" ||
      !/^[a-f0-9]{32}$/.test(preparation.fingerprint) ||
      Date.parse(preparation.scheduled_start) !==
        Date.parse(expectedStart) ||
      preparation.database_writes !== 0 ||
      preparation.calculator_recalculations !== 0 ||
      preparation.execution_authorised !== false
    ) {
      throw new Error(
        "Manual maintenance preparation did not reconcile.",
      );
    }
  }

  const preparation = await serviceRoleFetch(
    "rpc/smartpunt_prepare_manual_refresh_request",
    {
      method: "POST",
      body: JSON.stringify({
        p_race_id: raceId,
      }),
    },
  );

  validatePreparation(preparation);

  const calculation =
    await calculateMaintenancePredictions(
      raceId,
      automationSecret,
    );

  if (
    !calculation ||
    calculation.success !== true ||
    calculation.mode !== "CALCULATION_ONLY" ||
    Number(calculation.raceId) !== raceId ||
    calculation.scoringVersion !== "v7.4" ||
    calculation.database_writes !== 0 ||
    calculation.execution_authorised !== false ||
    calculation.calculator_recalculations !== 1 ||
    calculation.calculator_coverage_matches !== true ||
    calculation.power_coverage_matches !== true ||
    calculation.active_runner_count !==
      preparation.active_runners ||
    Date.parse(calculation.scheduled_start_utc) !==
      Date.parse(expectedStart) ||
    !/^[a-f0-9]{32}$/.test(
      calculation.scoring_fingerprint,
    ) ||
    !/^[a-f0-9]{32}$/.test(
      calculation.prediction_state_fingerprint,
    ) ||
    !Array.isArray(calculation.calculatorPredictions) ||
    !Array.isArray(calculation.powerRatingPredictions) ||
    calculation.calculatorPredictions.length !==
      preparation.active_runners ||
    calculation.powerRatingPredictions.length !==
      preparation.active_runners
  ) {
    throw new Error(
      "Manual maintenance calculation did not reconcile.",
    );
  }

  const finalPreparation = await serviceRoleFetch(
    "rpc/smartpunt_prepare_manual_refresh_request",
    {
      method: "POST",
      body: JSON.stringify({
        p_race_id: raceId,
      }),
    },
  );

  validatePreparation(finalPreparation);

  if (
    finalPreparation.fingerprint !==
      preparation.fingerprint ||
    finalPreparation.active_runners !==
      preparation.active_runners
  ) {
    throw new Error(
      "Manual maintenance inputs changed during calculation.",
    );
  }

  const finalSchedule =
    await resolvePuntingFormRaceSchedule(
      scheduleInput,
    );

  if (
    finalSchedule.status !== "BEFORE_START" ||
    finalSchedule.scheduledStartUtc !== expectedStart ||
    Date.now() >= Date.parse(expectedStart)
  ) {
    throw new Error(
      "The scheduled race start has changed or passed.",
    );
  }

  const finalState = await serviceRoleFetch(
    "rpc/smartpunt_read_prediction_state",
    {
      method: "POST",
      body: JSON.stringify({
        p_race_id: raceId,
      }),
    },
  );

  if (
    !finalState ||
    finalState.status !== "READY" ||
    Number(finalState.race_id) !== raceId ||
    finalState.race_status !== "published" ||
    finalState.calculator_released !== true ||
    finalState.database_writes !== 0 ||
    finalState.calculator_recalculations !== 0 ||
    finalState.execution_authorised !== false ||
    finalState.scoring_fingerprint !==
      calculation.scoring_fingerprint ||
    finalState.prediction_state_fingerprint !==
      calculation.prediction_state_fingerprint ||
    Date.now() >= Date.parse(expectedStart)
  ) {
    throw new Error(
      "Prediction state changed before manual maintenance refresh.",
    );
  }

  const result = await serviceRoleFetch(
    "rpc/smartpunt_execute_manual_maintenance_refresh",
    {
      method: "POST",
      body: JSON.stringify({
        p_race_id: raceId,
        p_expected_scoring_fingerprint:
          calculation.scoring_fingerprint,
        p_scheduled_race_start_at:
          expectedStart,
        p_scoring_version:
          calculation.scoringVersion,
        p_calculator_payload:
          calculation.calculatorPredictions,
        p_power_payload:
          calculation.powerRatingPredictions,
        p_expected_prediction_state_fingerprint:
          calculation.prediction_state_fingerprint,
      }),
    },
  );

  if (
    !result ||
    result.status !== "APPLIED" ||
    Number(result.race_id) !== raceId ||
    result.scoring_version !== calculation.scoringVersion ||
    result.active_runners !== preparation.active_runners ||
    result.calculator_predictions !== preparation.active_runners ||
    result.power_rating_predictions !== preparation.active_runners ||
    result.audit_records_completed !== 1
  ) {
    throw new Error(
      "Manual maintenance refresh could not be confirmed. " +
        "Reconcile the maintenance audit before retrying.",
    );
  }

  console.info(
    "[SmartPunt Protected Manual Refresh]",
    {
      raceId,
      auditId: expectedAuditId,
      activeRunners: preparation.active_runners,
      scheduledStartUtc: expectedStart,
    },
  );

  return result;
}
export async function toggleRaceRunnerScratchAction(
  formData: FormData,
): Promise<ActionResult> {
  try {
    await requireRacingAdmin();
    const supabase = await createClient();

    const runnerId = Number(formData.get("runner_id"));
    const scratchedRaw = String(formData.get("scratched") ?? "").trim();

    if (!runnerId) {
      return { success: false, error: "Runner is required." };
    }

    const { data: runner, error: runnerError } = await supabase
      .from("race_runners")
      .select("id, race_id")
      .eq("id", runnerId)
      .maybeSingle();

    if (runnerError) {
      return { success: false, error: runnerError.message };
    }

    if (!runner?.race_id) {
      return { success: false, error: "Runner race could not be found." };
    }

    const scratched = scratchedRaw === "true";

    const protectedMaintenance =
      await executeProtectedManualScratching({
        raceId: Number(runner.race_id),
        runnerIds: [runnerId],
        scratched,
      });

    if (protectedMaintenance !== null) {
      revalidatePath("/current-races");
      revalidatePath("/race-archive");
      revalidatePath("/admin/calculator");
      revalidatePath("/smartpunt-calculator-live-picks");
      revalidatePath("/subscriber-dashboard");
      revalidatePath("/admin/power-rating-race-card");
      revalidatePath("/");

      return { success: true, error: null };
    }

    await assertManualMaintenanceClear(
      Number(runner.race_id),
      null,
    );

    const { error } = await supabase
      .from("race_runners")
      .update({
        scratched,
        updated_at: new Date().toISOString(),
      })
      .eq("id", runnerId);

    if (error) {
      return { success: false, error: error.message };
    }

await updateRacePlaceTermsFromActiveField({
  supabase,
  raceId: Number(runner.race_id),
});

/*
 * SMARTPUNT APPROVED LIVE REFRESH
 *
 * A genuine scratching or reinstatement is an approved
 * reason to update the released Calculator prediction.
 *
 * The helper will only refresh if:
 * - the meeting has already been released;
 * - the race is still published/open; and
 * - no race result has started being entered.
 */
try {
  await refreshReleasedCalculatorSnapshotForRace(
    Number(runner.race_id),
  );
} catch (snapshotError) {
  console.error(
    "Single-scratching Calculator snapshot refresh failed:",
    {
      raceId: Number(runner.race_id),
      runnerId,
      scratched,
      error: snapshotError,
    },
  );

  return {
    success: false,
    error:
      "The scratching was saved, but SmartPunt could not refresh the Calculator prediction for this race.",
  };
}

revalidatePath("/current-races");
    revalidatePath("/race-archive");
    revalidatePath("/admin/calculator");
    revalidatePath("/smartpunt-calculator-live-picks");
    revalidatePath("/");

    return { success: true, error: null };
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error
          ? error.message
          : "Failed to update scratch status.",
    };
  }
}
export async function bulkScratchRaceRunnersAction(
  formData: FormData,
): Promise<ActionResult> {
  try {
    const profile = await requireRacingAdmin();
    const supabase = await createClient();

    const raceId = Number(formData.get("race_id"));
    const runnerIdsRaw = String(formData.get("runner_ids") ?? "").trim();

    if (!raceId) {
      return { success: false, error: "Race is required." };
    }

    let runnerIds: number[] = [];

    try {
      const parsed = JSON.parse(runnerIdsRaw || "[]");

      runnerIds = Array.isArray(parsed)
        ? parsed.map((value) => Number(value)).filter(Boolean)
        : [];
    } catch {
      runnerIds = runnerIdsRaw
        .split(",")
        .map((value) => Number(value.trim()))
        .filter(Boolean);
    }

    const uniqueRunnerIds = Array.from(new Set(runnerIds));

    if (!uniqueRunnerIds.length) {
      return { success: true, error: null };
    }

    const { data: matchingRunners, error: matchingError } = await supabase
      .from("race_runners")
      .select("id")
      .eq("race_id", raceId)
      .in("id", uniqueRunnerIds);

    if (matchingError) {
      return { success: false, error: matchingError.message };
    }

    const safeRunnerIds = (matchingRunners || [])
      .map((runner: any) => Number(runner.id))
      .filter(Boolean);

    const scratchingContext = String(
      formData.get("scratching_context") ?? "",
    );

    if (!safeRunnerIds.length) {
      if (scratchingContext === "resulting") {
        return {
          success: false,
          error:
            "None of the submitted runners match this race.",
        };
      }

      return { success: true, error: null };
    }

    if (
      scratchingContext !== "" &&
      scratchingContext !== "resulting"
    ) {
      throw new Error(
        "Invalid scratching context.",
      );
    }

    if (scratchingContext === "resulting") {
      if (
        !Number.isSafeInteger(raceId) ||
        raceId <= 0 ||
        uniqueRunnerIds.some(
          (id) => !Number.isSafeInteger(id) || id <= 0,
        ) ||
        safeRunnerIds.length !== uniqueRunnerIds.length
      ) {
        throw new Error(
          "Invalid resulting runner identities.",
        );
      }

      const { data: race, error: raceError } =
        await supabase
          .from("races")
          .select(
            "id, meeting_id, race_number, status, abandoned_at",
          )
          .eq("id", raceId)
          .single();

      if (
        raceError ||
        !race ||
        race.status !== "published" ||
        race.abandoned_at
      ) {
        throw new Error(
          "This race is not eligible for resulting.",
        );
      }

      const { data: meeting, error: meetingError } =
        await supabase
          .from("meetings")
          .select("id, meeting_date, abandoned_at")
          .eq("id", race.meeting_id)
          .single();

      if (
        meetingError ||
        !meeting ||
        meeting.abandoned_at
      ) {
        throw new Error(
          "Resulting meeting could not be verified.",
        );
      }

      const meetingMaps = await serviceRoleSelect(
        `pf_meeting_map?select=pf_meeting_id` +
          `&smartpunt_meeting_id=eq.${Number(meeting.id)}` +
          `&limit=2`,
      );

      const raceMaps = await serviceRoleSelect(
        `pf_race_map?select=pf_race_id,pf_meeting_id` +
          `&smartpunt_race_id=eq.${raceId}` +
          `&limit=2`,
      );

      if (
        !Array.isArray(meetingMaps) ||
        meetingMaps.length !== 1 ||
        !Array.isArray(raceMaps) ||
        raceMaps.length !== 1 ||
        String(meetingMaps[0].pf_meeting_id) !==
          String(raceMaps[0].pf_meeting_id)
      ) {
        throw new Error(
          "Resulting scratchings require verified provider mappings.",
        );
      }

      const scheduleInput = {
        raceId,
        meetingDate: String(meeting.meeting_date),
        raceNumber: Number(race.race_number),
        pfMeetingId: meetingMaps[0].pf_meeting_id,
        pfRaceId: raceMaps[0].pf_race_id,
      };

      const schedule =
        await resolvePuntingFormRaceSchedule(
          scheduleInput,
        );

      if (
        schedule.status !== "START_TIME_PASSED" ||
        !schedule.scheduledStartUtc ||
        !Number.isFinite(
          Date.parse(schedule.scheduledStartUtc),
        ) ||
        Date.now() <
          Date.parse(schedule.scheduledStartUtc)
      ) {
        throw new Error(
          "The scheduled race start has not been verified as passed.",
        );
      }

      const result = await serviceRoleFetch(
        "rpc/smartpunt_scratch_resulting_nonstarters",
        {
          method: "POST",
          body: JSON.stringify({
            p_race_id: raceId,
            p_runner_ids: safeRunnerIds,
            p_scheduled_start:
              schedule.scheduledStartUtc,
            p_administrator_id: profile.id,
          }),
        },
      );

      if (
        !result ||
        !["APPLIED", "NO_CHANGE"].includes(
          result.status,
        ) ||
        Number(result.race_id) !== raceId ||
        !Number.isInteger(result.changed_runners) ||
        result.changed_runners < 0 ||
        result.changed_runners > safeRunnerIds.length ||
        !Number.isInteger(result.active_runners) ||
        result.active_runners < 2 ||
        !["win_only", "top_2", "top_3"].includes(
          result.place_terms,
        ) ||
        !Array.isArray(result.changed_runner_ids) ||
        result.changed_runner_ids.length !==
          result.changed_runners ||
        result.changed_runner_ids.some(
          (id: unknown) =>
            typeof id !== "number" ||
            !Number.isSafeInteger(id) ||
            !safeRunnerIds.includes(id),
        ) ||
        new Set(result.changed_runner_ids).size !==
          result.changed_runner_ids.length ||
        result.calculator_recalculations !== 0 ||
        (
          result.status === "APPLIED" &&
          (
            result.changed_runners < 1 ||
            !Number.isSafeInteger(result.audit_id) ||
            result.audit_id <= 0
          )
        ) ||
        (
          result.status === "NO_CHANGE" &&
          (
            result.changed_runners !== 0 ||
            result.audit_id !== null
          )
        )
      ) {
        throw new Error(
          "Unexpected resulting scratching response. Check the saved runner states before retrying.",
        );
      }

      revalidatePath("/current-races");
      revalidatePath("/race-archive");
      revalidatePath("/admin/calculator");
      revalidatePath("/smartpunt-calculator-live-picks");
      revalidatePath("/subscriber-dashboard");
      revalidatePath("/admin/power-rating-race-card");
      revalidatePath("/");

      return { success: true, error: null };
    }

    const protectedMaintenance =
      await executeProtectedManualScratching({
        raceId,
        runnerIds: safeRunnerIds,
        scratched: true,
      });

    if (protectedMaintenance !== null) {
      revalidatePath("/current-races");
      revalidatePath("/race-archive");
      revalidatePath("/admin/calculator");
      revalidatePath("/smartpunt-calculator-live-picks");
      revalidatePath("/subscriber-dashboard");
      revalidatePath("/admin/power-rating-race-card");
      revalidatePath("/");

      return { success: true, error: null };
    }

    await assertManualMaintenanceClear(
      raceId,
      null,
    );

    const { error } = await supabase
      .from("race_runners")
      .update({
        scratched: true,
        updated_at: new Date().toISOString(),
      })
      .eq("race_id", raceId)
      .in("id", safeRunnerIds);

    if (error) {
      return { success: false, error: error.message };
    }

await updateRacePlaceTermsFromActiveField({
  supabase,
  raceId,
});

/*
 * SMARTPUNT APPROVED LIVE REFRESH
 *
 * Bulk/imported scratchings are treated exactly the same
 * as a manual scratching: refresh the authoritative
 * released snapshot for this race if the race is still
 * eligible for a pre-race update.
 */
try {
  await refreshReleasedCalculatorSnapshotForRace(
    raceId,
  );
} catch (snapshotError) {
  console.error(
    "Bulk-scratching Calculator snapshot refresh failed:",
    {
      raceId,
      runnerIds: safeRunnerIds,
      error: snapshotError,
    },
  );

  return {
    success: false,
    error:
      "The scratchings were saved, but SmartPunt could not refresh the Calculator prediction for this race.",
  };
}

revalidatePath("/current-races");
    revalidatePath("/race-archive");
    revalidatePath("/admin/calculator");
    revalidatePath("/smartpunt-calculator-live-picks");
    revalidatePath("/subscriber-dashboard");
revalidatePath("/admin/power-rating-race-card");
    revalidatePath("/");

    return { success: true, error: null };
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error
          ? error.message
          : "Failed to bulk scratch runners.",
    };
  }
}
export async function settleRaceRunnersAction(
  formData: FormData,
): Promise<ActionResult> {
  try {
    await requireRacingAdmin();
    const supabase = await createClient();

    const raceId = Number(formData.get("race_id"));

    if (!raceId) {
      return { success: false, error: "Race is required." };
    }

    const { data: settlementRace, error: settlementRaceError } =
      await supabase
        .from("races")
.select("id, status, abandoned_at, meeting_id, updated_at, place_terms")
        .eq("id", raceId)
        .single();

    if (settlementRaceError || !settlementRace) {
      return {
        success: false,
        error: "Unable to verify race status before settlement.",
      };
    }

    if (
      settlementRace.status !== "published" ||
      settlementRace.abandoned_at !== null
    ) {
      return {
        success: false,
        error:
          "Settlement refused. This race is already closed, abandoned or not published.",
      };
    }

    const { data: raceRunners, error: runnersError } = await supabase
      .from("race_runners")
.select(
  "id, race_id, horse_id, runner_number, scratched, updated_at, form_last_6, track_form_last_6, distance_form_last_6, finishing_position, starting_price, settled_at",
)
      .eq("race_id", raceId);

    if (runnersError) {
      return { success: false, error: runnersError.message };
    }

const bulkExpectedField = formData.get(
  "bulk_expected_field"
);

if (bulkExpectedField !== null) {
  const currentBulkField = JSON.stringify({
    race: [
      Number(settlementRace.id),
      Number(settlementRace.meeting_id),
      settlementRace.updated_at,
      settlementRace.place_terms,
    ],

    runners: [...(raceRunners || [])]
      .sort(
        (a, b) => Number(a.id) - Number(b.id)
      )
      .map((runner) => [
        Number(runner.id),
        Number(runner.horse_id),
        Number(runner.runner_number),
        runner.scratched,
        runner.updated_at,
      ]),
  });

  if (
    typeof bulkExpectedField !== "string" ||
    bulkExpectedField !== currentBulkField
  ) {
    return {
      success: false,
      error:
        "Bulk settlement refused. Race or runner field changed after approval.",
    };
  }
}

const previouslyResultedRunner = (raceRunners || []).find(
      (runner) =>
        runner.settled_at !== null ||
        runner.finishing_position !== null ||
        runner.starting_price !== null,
    );

    if (previouslyResultedRunner) {
      return {
        success: false,
        error:
          "Settlement refused. Existing runner results were detected. Manual review is required.",
      };
    }

    if (formData.get("saturday_batch") === "2026-11-28") {
      const expected = saturdayCandidates[String(raceId)];

      if (!expected) {
        return {
          success: false,
          error: "Race not in Saturday manifest.",
        };
      }

      const { data: liveRace, error: liveError } = await supabase
        .from("races")
        .select(
          "id, meeting_id, race_number, distance_m, place_terms, status, abandoned_at"
        )
        .eq("id", raceId)
        .single();

      const { data: liveMeeting, error: meetingError } = await supabase
        .from("meetings")
        .select("id, meeting_name, meeting_date, track_condition")
        .eq("id", expected.meetingId)
        .single();

      const { data: liveField, error: fieldError } = await supabase
        .from("race_runners")
        .select(
          "id, horse_id, runner_number, scratched, finishing_position, starting_price, settled_at"
        )
        .eq("race_id", raceId);

      if (
        liveError ||
        meetingError ||
        fieldError ||
        !liveRace ||
        !liveMeeting ||
        !liveField ||
        Number(liveRace.meeting_id) !== expected.meetingId ||
        Number(liveRace.race_number) !== expected.number ||
        Number(liveRace.distance_m) !== expected.distance ||
        (liveRace.place_terms ?? "top_3") !== expected.placeTerms ||
        liveRace.status !== "published" ||
        liveRace.abandoned_at !== null ||
        liveMeeting.meeting_date !== expected.date ||
        liveMeeting.meeting_name !== expected.meeting ||
        liveMeeting.track_condition !== expected.condition ||
        liveField.length !== expected.rows.length
      ) {
        return {
          success: false,
          error: "Saturday race or meeting changed; review manually.",
        };
      }

      const { data: liveHorses, error: horseError } = await supabase
        .from("horses")
        .select("id, horse_name")
        .in("id", expected.rows.map((row) => row.horseId));

      if (horseError || !liveHorses) {
        return {
          success: false,
          error: "Unable to verify horse identities.",
        };
      }

      for (const row of expected.rows) {
        const runner = liveField.find(
          (r) => Number(r.id) === row.id
        );

        const horse = liveHorses.find(
          (h) => Number(h.id) === row.horseId
        );

        if (
          !runner ||
          !horse ||
          horse.horse_name !== row.name ||
          Number(runner.horse_id) !== row.horseId ||
          Number(runner.runner_number) !== row.number ||
          Boolean(runner.scratched) !== row.scratched ||
          runner.finishing_position !== null ||
          runner.starting_price !== null ||
          runner.settled_at !== null ||
          formData.get(`finishing_position_${row.id}`) !==
            String(row.position ?? "") ||
          formData.get(`starting_price_${row.id}`) !==
            String(row.sp ?? "")
        ) {
          return {
            success: false,
            error: `Saturday runner changed: ${row.name}. Review manually.`,
          };
        }
      }

      if (
        (raceRunners ?? []).length !== expected.rows.length ||
        expected.rows.some(
          (row) =>
            !(raceRunners ?? []).some(
              (r) =>
                Number(r.id) === row.id &&
                Boolean(r.scratched) === row.scratched &&
                Number(r.horse_id) === row.horseId
            )
        )
      ) {
        return {
          success: false,
          error: "Field changed during verification.",
        };
      }
    }

    const now = new Date().toISOString();
    const runnersById = new Map<number, any>();
    const scratchedMap = new Map<number, boolean>();

    for (const runner of raceRunners || []) {
      const runnerId = Number((runner as any).id);
      runnersById.set(runnerId, runner);
      scratchedMap.set(runnerId, Boolean((runner as any).scratched));
    }

    const updates: Array<{
      id: number;
      finishing_position: number | null;
      starting_price: number | null;
      won: boolean | null;
      placed: boolean | null;
      settled_at: string | null;
      updated_at: string;
    }> = [];

    for (const [key, value] of formData.entries()) {
      if (!key.startsWith("finishing_position_")) continue;

      const runnerId = Number(key.replace("finishing_position_", ""));
      const finishingPositionRaw = String(value ?? "").trim();

      if (!runnerId) continue;

      const isScratched = scratchedMap.get(runnerId) === true;

      if (isScratched) {
        updates.push({
          id: runnerId,
          finishing_position: null,
          starting_price: null,
          won: false,
          placed: false,
          settled_at: now,
          updated_at: now,
        });
        continue;
      }

      const finishingPosition = finishingPositionRaw
        ? Number(finishingPositionRaw)
        : null;
      const startingPriceRaw = String(
        formData.get(`starting_price_${runnerId}`) ?? "",
      ).trim();
      const startingPrice = startingPriceRaw ? Number(startingPriceRaw) : null;

      const hasFinish =
        finishingPosition !== null && !Number.isNaN(finishingPosition);

      updates.push({
        id: runnerId,
        finishing_position: hasFinish ? finishingPosition : null,
        starting_price:
          startingPrice !== null && !Number.isNaN(startingPrice)
            ? startingPrice
            : null,
        won: hasFinish ? finishingPosition === 1 : false,
        placed: hasFinish ? finishingPosition <= 3 : false,
        settled_at: now,
        updated_at: now,
      });
    }

if (!updates.length) {
  return {
    success: false,
    error: "No runner results were submitted.",
  };
}

const submittedRunnerIds = new Set(
  updates.map((update) => update.id),
);

const raceRunnerIds = new Set(
  (raceRunners || []).map(
    (runner: any) => Number(runner.id),
  ),
);

const unknownRunner = updates.find(
  (update) => !raceRunnerIds.has(update.id),
);

if (unknownRunner) {
  return {
    success: false,
    error:
      "One or more submitted runners do not belong to this race.",
  };
}

const activeRaceRunners = (raceRunners || []).filter(
  (runner: any) => runner.scratched !== true,
);

const activeRunnerCount = activeRaceRunners.length;

const missingActiveRunner = activeRaceRunners.find(
  (runner: any) =>
    !submittedRunnerIds.has(Number(runner.id)),
);

if (missingActiveRunner) {
  return {
    success: false,
    error:
      "Every active runner must have a submitted result.",
  };
}

const activeUpdates = updates.filter(
  (update) => scratchedMap.get(update.id) !== true,
);

const allowBulkDnf =
  bulkExpectedField !== null &&
  formData.get("bulk_confirmed_dnf") === "true";

const invalidFinish = activeUpdates.find(
  (update) =>
    update.finishing_position === null ||
    !Number.isInteger(update.finishing_position) ||
    update.finishing_position < 1 ||
    (
      update.finishing_position > activeRunnerCount &&
      !(
        allowBulkDnf &&
        update.finishing_position === 99
      )
    ),
);

if (invalidFinish) {
  return {
    success: false,
    error: allowBulkDnf
      ? `Finishing positions must be whole numbers from 1 to ${activeRunnerCount}, or 99 for a confirmed non-finisher.`
      : `Finishing positions must be whole numbers from 1 to ${activeRunnerCount}.`,
  };
}

const hasWinner = activeUpdates.some(
  (update) => update.finishing_position === 1,
);

if (!hasWinner) {
  return {
    success: false,
    error:
      "At least one runner must be entered as finishing position 1.",
  };
}

const invalidStartingPrice = activeUpdates.find(
  (update) =>
    update.starting_price !== null &&
    (!Number.isFinite(update.starting_price) ||
      update.starting_price <= 1),
);

if (invalidStartingPrice) {
  return {
    success: false,
    error:
      "Any entered starting price must be greater than 1.00.",
  };
}

const rpcResults = updates.map((update) => ({
      runner_id: update.id,
      finishing_position: update.finishing_position,
      starting_price: update.starting_price,
    }));

/*
 * IMPORTANT: DO NOT RECALCULATE THE CALCULATOR HERE.
 *
 * The prediction used for settlement must be the prediction
 * that was already available before the race.
 *
 * Recalculating at settlement can introduce same-day information
 * from races that have already been resulted and can incorrectly
 * change an existing Win / Place / No Bet decision immediately
 * before it is graded.
 *
 * Race results are allowed to update horse/history information
 * AFTER settlement for use in future races, but must never
 * rewrite the prediction for the race being settled.
 */
const { error: rpcError } = await supabase.rpc("settle_race_fast", {
      p_race_id: raceId,
      p_results: rpcResults,
    });

    if (rpcError) {
      return { success: false, error: rpcError.message };
    }

/*
 * MAVERICK EXOTIC SETTLEMENT
 *
 * Grade the Maverick exotic from the same official finishing
 * positions submitted for this race.
 *
 * IMPORTANT:
 * - Do not recalculate any SmartPunt prediction here.
 * - Original Maverick selections remain untouched.
 * - The actual top finishing order is frozen into result_order.
 * - Any dead heat affecting the positions required by the
 *   exotic is treated as VOID.
 */
const maverickExoticTips =
  (await serviceRoleSelect(
    `maverick_exotic_tips` +
      `?select=id,race_id,bet_type,mode,selections` +
      `&race_id=eq.${Number(raceId)}` +
      `&status=eq.active`,
  )) as Array<{
    id: number;
    race_id: number;
    bet_type: string | null;
    mode: string | null;
    selections: any;
  }> | null;

const exoticResultOrder = activeUpdates
  .filter(
    (update) =>
      update.finishing_position !== null &&
      update.finishing_position !== undefined &&
      Number(update.finishing_position) >= 1 &&
      Number(update.finishing_position) <= 3,
  )
  .sort((a, b) => {
    const positionDifference =
      Number(a.finishing_position) -
      Number(b.finishing_position);

    if (positionDifference !== 0) {
      return positionDifference;
    }

    return Number(a.id) - Number(b.id);
  })
  .map((update) => {
    const runner =
      runnersById.get(Number(update.id));

    return {
      race_runner_id: Number(update.id),
      horse_id:
        Number(runner?.horse_id) || null,
      finishing_position:
        Number(update.finishing_position),
    };
  });

const getFinishersAtPosition = (
  position: number,
) =>
  activeUpdates.filter(
    (update) =>
      Number(update.finishing_position) ===
      position,
  );

for (
  const exoticTip of
  maverickExoticTips || []
) {
  const betType = String(
    exoticTip.bet_type || "",
  )
    .trim()
    .toLowerCase();

  const mode = String(
    exoticTip.mode || "",
  )
    .trim()
    .toLowerCase();

  const selections =
    Array.isArray(exoticTip.selections)
      ? exoticTip.selections
      : [];

  const selectedRunnerIds =
    new Set(
      selections
        .map((selection: any) =>
          Number(
            selection?.race_runner_id,
          ),
        )
        .filter(Boolean),
    );

  let status:
    | "won"
    | "lost"
    | "void" = "lost";

  let won:
    | boolean
    | null = false;

  if (betType === "quinella") {
    const firstPlaceFinishers =
      getFinishersAtPosition(1);

    const secondPlaceFinishers =
      getFinishersAtPosition(2);

    const hasRelevantDeadHeat =
      firstPlaceFinishers.length !== 1 ||
      secondPlaceFinishers.length !== 1;

    if (hasRelevantDeadHeat) {
      status = "void";
      won = null;
    } else {
      const firstRunnerId =
        Number(
          firstPlaceFinishers[0].id,
        );

      const secondRunnerId =
        Number(
          secondPlaceFinishers[0].id,
        );

      const landed =
        selectedRunnerIds.has(
          firstRunnerId,
        ) &&
        selectedRunnerIds.has(
          secondRunnerId,
        );

      status = landed
        ? "won"
        : "lost";

      won = landed;
    }
  } else if (
    betType === "trifecta"
  ) {
    const firstPlaceFinishers =
      getFinishersAtPosition(1);

    const secondPlaceFinishers =
      getFinishersAtPosition(2);

    const thirdPlaceFinishers =
      getFinishersAtPosition(3);

    const hasRelevantDeadHeat =
      firstPlaceFinishers.length !== 1 ||
      secondPlaceFinishers.length !== 1 ||
      thirdPlaceFinishers.length !== 1;

    if (hasRelevantDeadHeat) {
      status = "void";
      won = null;
    } else {
      const finishingRunnerByPosition =
        new Map<number, number>([
          [
            1,
            Number(
              firstPlaceFinishers[0].id,
            ),
          ],
          [
            2,
            Number(
              secondPlaceFinishers[0].id,
            ),
          ],
          [
            3,
            Number(
              thirdPlaceFinishers[0].id,
            ),
          ],
        ]);

      if (mode === "all_ways") {
        const landed =
          [1, 2, 3].every(
            (position) =>
              selectedRunnerIds.has(
                Number(
                  finishingRunnerByPosition.get(
                    position,
                  ),
                ),
              ),
          );

        status = landed
          ? "won"
          : "lost";

        won = landed;
      } else if (
        mode === "positional"
      ) {
        const landed =
          [1, 2, 3].every(
            (position) => {
              const finishingRunnerId =
                Number(
                  finishingRunnerByPosition.get(
                    position,
                  ),
                );

              const matchingSelection =
                selections.find(
                  (
                    selection: any,
                  ) =>
                    Number(
                      selection
                        ?.race_runner_id,
                    ) ===
                    finishingRunnerId,
                );

              return (
                Array.isArray(
                  matchingSelection
                    ?.positions,
                ) &&
                matchingSelection.positions
                  .map(Number)
                  .includes(position)
              );
            },
          );

        status = landed
          ? "won"
          : "lost";

        won = landed;
      } else {
        status = "void";
        won = null;
      }
    }
  } else {
    status = "void";
    won = null;
  }

  await serviceRolePatch(
    `maverick_exotic_tips?id=eq.${Number(
      exoticTip.id,
    )}`,
    {
      status,
      won,
      result_order:
        exoticResultOrder,
      settled_at: now,
      updated_at: now,
    },
  );
}

    const { data: orphanedUserBets, error: orphanedUserBetsError } =
      await supabase
        .from("user_bets")
        .select(
          `
            id,
            race_id,
            race_runner_id,
            horse_id,
            bet_type,
            odds_taken,
            stake_points,
            win_odds_taken,
            place_odds_taken,
            win_stake_points,
            place_stake_points
          `,
        )
        .eq("race_id", raceId)
        .is("settled_at", null)
        .is("race_runner_id", null);

    if (orphanedUserBetsError) {
      return {
        success: false,
        error: orphanedUserBetsError.message,
      };
    }

    for (const userBet of orphanedUserBets || []) {
      const matchingUpdate = updates.find((update) => {
        const matchingRunner = runnersById.get(update.id);

        return (
          Number(matchingRunner?.race_id) === Number(userBet.race_id) &&
          Number(matchingRunner?.horse_id) === Number(userBet.horse_id)
        );
      });

      if (!matchingUpdate) {
        continue;
      }

      const matchingRunner = runnersById.get(matchingUpdate.id);

      if (
        !matchingRunner ||
        matchingUpdate.finishing_position === null ||
        matchingUpdate.finishing_position === undefined
      ) {
        continue;
      }

      const finishingPosition = Number(
        matchingUpdate.finishing_position,
      );

      const rawBetType = String(userBet.bet_type || "")
        .trim()
        .toLowerCase();

      const isEachWay = rawBetType.includes("each way");
      const isPlaceBet = rawBetType.includes("place");
      const isWinBet = !isEachWay && !isPlaceBet;

      const won = finishingPosition === 1;
      const placed = finishingPosition <= 3;

      const stakePoints = Number(userBet.stake_points || 0);
      const oddsTaken = Number(userBet.odds_taken || 0);

      const winOddsTaken = Number(
        userBet.win_odds_taken || oddsTaken || 0,
      );
      const placeOddsTaken = Number(
        userBet.place_odds_taken || 0,
      );

      const winStakePoints = Number(
        userBet.win_stake_points || 0,
      );
      const placeStakePoints = Number(
        userBet.place_stake_points || 0,
      );

      let returnPoints = 0;

      if (isEachWay) {
        const winReturn = won
          ? winOddsTaken * winStakePoints
          : 0;

        const placeReturn = placed
          ? placeOddsTaken * placeStakePoints
          : 0;

        returnPoints = winReturn + placeReturn;
      } else if (isPlaceBet) {
        returnPoints = placed
          ? oddsTaken * stakePoints
          : 0;
      } else if (isWinBet) {
        returnPoints = won
          ? oddsTaken * stakePoints
          : 0;
      }

      returnPoints = Number(returnPoints.toFixed(2));

      const profitLossPoints = Number(
        (returnPoints - stakePoints).toFixed(2),
      );

      const { error: orphanedUserBetUpdateError } =
        await supabase
          .from("user_bets")
          .update({
            race_runner_id: Number(matchingUpdate.id),
            finishing_position: finishingPosition,
            won,
            placed,
            return_points: returnPoints,
            profit_loss_points: profitLossPoints,
            settled_at: now,
            updated_at: now,
          })
          .eq("id", Number(userBet.id))
          .is("settled_at", null);

      if (orphanedUserBetUpdateError) {
        return {
          success: false,
          error: orphanedUserBetUpdateError.message,
        };
      }
    }

    const horseIds = Array.from(
      new Set(
        updates
          .filter(
            (update) =>
              update.finishing_position !== null &&
              update.finishing_position !== undefined &&
              update.finishing_position > 0,
          )
          .map((update) => Number(runnersById.get(update.id)?.horse_id))
          .filter(Boolean),
      ),
    );

if (horseIds.length > 0) {
  const { data: horseRows, error: horseFetchError } = await supabase
    .from("horses")
.select(`
  id,
  horse_name,
  form_last_6,
  track_form_last_6,
  distance_form_last_6,
  good_track_record,
  soft_track_record,
  heavy_track_record,
  synthetic_track_record
`)
    .in("id", horseIds);

  if (horseFetchError) {
    return { success: false, error: horseFetchError.message };
  }

  const horseRowsById = new Map<number, any>();

  for (const horse of horseRows || []) {
    horseRowsById.set(Number((horse as any).id), horse);
  }
const raceIdsForCondition = Array.from(
  new Set(
    updates
      .map((update) => runnersById.get(update.id)?.race_id)
      .filter(Boolean),
  ),
);

const { data: raceConditionRows, error: raceConditionError } =
  raceIdsForCondition.length > 0
    ? await supabase
        .from("races")
.select(
"id, meeting_id, distance_m, track_condition, meetings(meeting_name, track_condition)",
)
        .in("id", raceIdsForCondition)
    : { data: [], error: null };

if (raceConditionError) {
  return { success: false, error: raceConditionError.message };
}

const raceDetailsByRaceId = new Map<
  number,
  {
    trackName: string;
    trackCondition: string;
    distanceM: number | null;
  }
>();

for (const raceRow of raceConditionRows || []) {
  const meetingData = Array.isArray((raceRow as any).meetings)
    ? (raceRow as any).meetings[0]
    : (raceRow as any).meetings;

raceDetailsByRaceId.set(Number((raceRow as any).id), {
  trackName: String(meetingData?.meeting_name || ""),
  trackCondition: String(
    (raceRow as any).track_condition ||
    meetingData?.track_condition ||
    ""
  ),
  distanceM: Number((raceRow as any).distance_m || 0) || null,
});
}
 await Promise.all(
  updates.map(async (update) => {
    if (
      update.finishing_position === null ||
      update.finishing_position === undefined ||
      update.finishing_position <= 0
    ) {
      return;
    }

    const matchingRunner = runnersById.get(update.id);
    const horseId = Number(matchingRunner?.horse_id);

    if (!horseId) return;

    let horseRow = horseRowsById.get(horseId) || null;

    if (!horseRow) {
      const horseName =
        String(matchingRunner?.horse_name || "").trim() || "Unknown horse";

      const { data: createdHorseRow, error: createHorseError } =
        await supabase
          .from("horses")
          .insert({
            id: horseId,
            horse_name: horseName,
            normalised_name: normaliseHorseName(horseName),

            form_last_6: null,
            track_form_last_6: null,
            distance_form_last_6: null,

            good_track_record: null,
            soft_track_record: null,
            heavy_track_record: null,
            synthetic_track_record: null,
          })
          .select(`
            id,
            horse_name,
            form_last_6,
            track_form_last_6,
            distance_form_last_6,
            good_track_record,
            soft_track_record,
            heavy_track_record,
            synthetic_track_record
          `)
          .single();

      if (createHorseError) {
        throw new Error(createHorseError.message);
      }

      horseRow = createdHorseRow;
      horseRowsById.set(horseId, horseRow);
    }

    const existingHorseForm =
      horseRow?.form_last_6 ||
      normaliseImportedForm(String(matchingRunner?.form_last_6 || ""));

    const raceDetails = raceDetailsByRaceId.get(
      Number(matchingRunner?.race_id),
    );

    const trackName = String(raceDetails?.trackName || "");
    const trackCondition = String(raceDetails?.trackCondition || "").toLowerCase();

    const { error: horseUpdateError } = await supabase
      .from("horses")
      .update({
        form_last_6: updateFormStringWithResult(
          existingHorseForm || null,
          Number(update.finishing_position),
        ),

        good_track_record: trackCondition.startsWith("good")
          ? updateStatRecordWithResult(
              horseRow?.good_track_record || null,
              Number(update.finishing_position),
            )
          : horseRow?.good_track_record || null,

        soft_track_record: trackCondition.startsWith("soft")
          ? updateStatRecordWithResult(
              horseRow?.soft_track_record || null,
              Number(update.finishing_position),
            )
          : horseRow?.soft_track_record || null,

        heavy_track_record: trackCondition.startsWith("heavy")
          ? updateStatRecordWithResult(
              horseRow?.heavy_track_record || null,
              Number(update.finishing_position),
            )
          : horseRow?.heavy_track_record || null,

        synthetic_track_record: trackCondition.startsWith("synthetic")
          ? updateStatRecordWithResult(
              horseRow?.synthetic_track_record || null,
              Number(update.finishing_position),
            )
          : horseRow?.synthetic_track_record || null,

        updated_at: now,
      })
      .eq("id", horseId);

    if (horseUpdateError) {
      throw new Error(horseUpdateError.message);
    }
        await updateHorseTrackStat({
          supabase,
          horseId,
          trackName,
          finishingPosition: Number(update.finishing_position),
          now,
        });

await updateHorseDistanceStat({
  supabase,
  horseId,
  distance: raceDetails?.distanceM,
  finishingPosition: Number(update.finishing_position),
  now,
});

await updateHorseConditionStat({
  supabase,
  horseId,
  condition: trackCondition,
  finishingPosition: Number(update.finishing_position),
  now,
});
      }),
    );
  }

    const { error: closeRaceError } = await supabase
      .from("races")
      .update({
        status: "closed",
        updated_at: now,
      })
      .eq("id", raceId);

    if (closeRaceError) {
      return { success: false, error: closeRaceError.message };
    }

    revalidatePath("/admin/race-builder");
    revalidatePath("/current-races");
    revalidatePath("/race-archive");
    revalidatePath("/admin/horses");
    revalidatePath("/resulted-tips");
revalidatePath("/my-resulted-tips");
revalidatePath("/fortune-on-5");
revalidatePath("/admin/fortune-on-5");
revalidatePath("/");

    return { success: true, error: null };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : "Failed to settle race.",
    };
  }
}
function normaliseJockeyProfileName(value: string) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export async function upsertJockeyProfileAction(formData: FormData): Promise<void> {
  const profile = await getCurrentProfile();

  if (!profile || !["admin", "staff_admin"].includes(profile.role)) {
    throw new Error("Unauthorized");
  }

  const supabase = await createClient();

  const id = String(formData.get("id") || "").trim();
  const jockeyName = String(formData.get("jockey_name") || "").trim();
  const manualRatingRaw = String(formData.get("manual_rating") || "").trim();
  const confidenceTag = String(formData.get("confidence_tag") || "").trim();
  const notes = String(formData.get("notes") || "").trim();

  if (!jockeyName) {
    throw new Error("Jockey name is required.");
  }

  const manualRating = manualRatingRaw ? Number(manualRatingRaw) : null;

  if (
    manualRating !== null &&
    (!Number.isFinite(manualRating) || manualRating < 1 || manualRating > 100)
  ) {
    throw new Error("Manual rating must be between 1 and 100.");
  }

  const payload = {
    jockey_name: jockeyName,
    normalised_name: normaliseJockeyProfileName(jockeyName),
    manual_rating: manualRating,
    confidence_tag: confidenceTag || null,
    notes: notes || null,
    updated_at: new Date().toISOString(),
  };

  if (id) {
    const { error } = await supabase
      .from("jockey_profiles")
      .update(payload)
      .eq("id", Number(id));

    if (error) throw new Error(error.message);
  } else {
    const { error } = await supabase
      .from("jockey_profiles")
      .upsert(
        {
          ...payload,
          rating: 55,
        },
        { onConflict: "normalised_name" },
      );

    if (error) throw new Error(error.message);
  }

  revalidatePath("/admin/jockeys");
  revalidatePath("/admin/calculator");
}

export async function deleteJockeyProfileAction(formData: FormData): Promise<void> {
  const profile = await getCurrentProfile();

  if (!profile || !["admin", "staff_admin"].includes(profile.role)) {
    throw new Error("Unauthorized");
  }

  const supabase = await createClient();
  const id = Number(formData.get("id"));

  if (!id) {
    throw new Error("Jockey profile is required.");
  }

  const { error } = await supabase.from("jockey_profiles").delete().eq("id", id);

  if (error) throw new Error(error.message);

  revalidatePath("/admin/jockeys");
  revalidatePath("/admin/calculator");
}

function getFortuneWeekRange(dateValue: string) {
  const date = dateValue ? new Date(`${dateValue}T00:00:00`) : new Date();

  if (Number.isNaN(date.getTime())) {
    throw new Error("Valid Fortune on 5 date is required.");
  }

  const day = date.getDay();
  const mondayOffset = day === 0 ? -6 : 1 - day;
  const monday = new Date(date);
  monday.setDate(date.getDate() + mondayOffset);
  monday.setHours(0, 0, 0, 0);

  const sunday = new Date(monday);
  sunday.setDate(monday.getDate() + 6);

  const toDateOnly = (value: Date) => value.toISOString().slice(0, 10);

  return {
    publishedDate: toDateOnly(date),
    weekStartDate: toDateOnly(monday),
    weekEndDate: toDateOnly(sunday),
  };
}

export async function createFortuneFiveAction(
  formData: FormData,
): Promise<void> {
  const profile = await requireAdmin();
  const supabase = await createClient();

  const title = String(formData.get("title") ?? "").trim();
  const description = String(formData.get("description") ?? "").trim();
  const publishedDateRaw = String(formData.get("published_date") ?? "").trim();

  const returnToRaw = String(
    formData.get("return_to") ?? "",
  ).trim();

  const returnTo =
    returnToRaw === "/mobile-admin/fortune-on-5"
      ? "/mobile-admin/fortune-on-5"
      : "/admin/fortune-on-5";

  if (!title) {
    throw new Error("Fortune on 5 title is required.");
  }

  if (!publishedDateRaw) {
    throw new Error("Fortune on 5 date is required.");
  }

  const { publishedDate, weekStartDate, weekEndDate } =
    getFortuneWeekRange(publishedDateRaw);

  const legRunnerIds = [1, 2, 3, 4, 5]
    .map((legNumber) => Number(formData.get(`leg_${legNumber}_race_runner_id`) || 0))
    .filter(Boolean);

  if (legRunnerIds.length !== 5) {
    throw new Error("Fortune on 5 requires exactly five legs.");
  }

  if (new Set(legRunnerIds).size !== 5) {
    throw new Error("Each Fortune on 5 leg must be a different runner.");
  }

  const { data: runnerRows, error: runnersError } = await supabase
    .from("race_runners")
    .select("*, races(*), horses(*)")
    .in("id", legRunnerIds);

  if (runnersError) {
    throw new Error(runnersError.message);
  }

  const runnersById = new Map<number, any>();
  for (const runner of runnerRows || []) {
    runnersById.set(Number((runner as any).id), runner);
  }

  const missingRunner = legRunnerIds.find((runnerId) => !runnersById.has(runnerId));
  if (missingRunner) {
    throw new Error("One of the selected Fortune on 5 runners could not be found.");
  }

  const meetingIds = Array.from(
    new Set(
      (runnerRows || [])
        .map((runner: any) => Number(runner?.races?.meeting_id || 0))
        .filter(Boolean),
    ),
  );

  const { data: meetingRows, error: meetingsError } = meetingIds.length
    ? await supabase
        .from("meetings")
        .select("id, meeting_name")
        .in("id", meetingIds)
    : { data: [], error: null };

  if (meetingsError) {
    throw new Error(meetingsError.message);
  }

  const meetingsById = new Map<number, any>();
  for (const meeting of meetingRows || []) {
    meetingsById.set(Number((meeting as any).id), meeting);
  }

  const insertedFortuneFives = await serviceRoleFetch(
    "fortune_fives?select=id",
    {
      method: "POST",
      headers: {
        Prefer: "return=representation",
      },
      body: JSON.stringify({
        title,
        description: description || null,
        week_start_date: weekStartDate,
        week_end_date: weekEndDate,
        published_date: publishedDate,
        status: "active",
        created_by: profile.id,
      }),
    },
  );

  const fortuneFive = Array.isArray(insertedFortuneFives)
    ? insertedFortuneFives[0]
    : insertedFortuneFives;

  if (!fortuneFive?.id) {
    throw new Error("Fortune on 5 could not be created.");
  }

  const legRows = [1, 2, 3, 4, 5].map((legNumber) => {
    const runnerId = Number(formData.get(`leg_${legNumber}_race_runner_id`) || 0);
    const runner = runnersById.get(runnerId);
    const race = (runner as any).races;
    const horse = (runner as any).horses;
    const betType = String(formData.get(`leg_${legNumber}_bet_type`) ?? "Win");

    return {
      fortune_five_id: fortuneFive.id,
      leg_number: legNumber,
      race_id: race?.id || runner.race_id || null,
      race_runner_id: runner.id,
      horse_id: horse?.id || runner.horse_id || null,
      race: race
        ? `${meetingsById.get(Number(race.meeting_id))?.meeting_name || "Meeting"} — R${race.race_number} ${race.race_name || "Race"}`
        : "Race",
      horse: horse?.horse_name || "Unknown horse",
      bet_type: betType,
      leg_status: "pending",
    };
  });

  await serviceRoleFetch("fortune_five_legs", {
    method: "POST",
    headers: {
      Prefer: "return=minimal",
    },
    body: JSON.stringify(legRows),
  });

  revalidatePath("/");
  revalidatePath("/admin/fortune-on-5");
  revalidatePath("/mobile-admin/fortune-on-5");
  revalidatePath("/fortune-on-5");

  redirect(returnTo);
}

export async function acceptFortuneFiveAction(
  formData: FormData,
): Promise<void> {
  const profile = await getCurrentProfile();

  if (!profile || profile.status !== "active") {
    throw new Error("Unauthorized");
  }

  const supabase = await createClient();
  const fortuneFiveId = Number(formData.get("fortune_five_id") || 0);
  const oddsTaken = Number(formData.get("odds_taken") || 0);

  if (!fortuneFiveId) {
    throw new Error("Fortune on 5 selection is required.");
  }

  if (!oddsTaken || Number.isNaN(oddsTaken) || oddsTaken <= 1) {
    throw new Error("Valid multi odds are required.");
  }

  const { error } = await supabase.from("user_fortune_fives").insert({
    user_id: profile.id,
    fortune_five_id: fortuneFiveId,
    odds_taken: oddsTaken,
    stake_points: 1,
  });

  if (error) {
    throw new Error(error.message);
  }

  revalidatePath("/fortune-on-5");
}

export async function resultFortuneFiveAction(
  formData: FormData,
): Promise<void> {
  await requireAdmin();
  const supabase = await createClient();

  const fortuneFiveId = Number(formData.get("fortune_five_id") || 0);
  const result = String(formData.get("result") ?? "").trim();

  if (!fortuneFiveId) {
    throw new Error("Fortune on 5 result is required.");
  }

  const isWon = result === "won";
  const isLost = result === "lost";
  const isVoid = result === "void";

  if (!isWon && !isLost && !isVoid) {
    throw new Error("Choose Won, Lost, or Void.");
  }

  const now = new Date().toISOString();

  const { error: fortuneError } = await supabase
    .from("fortune_fives")
    .update({
      status: isVoid ? "void" : "settled",
      won: isVoid ? null : isWon,
      settled_at: now,
    })
    .eq("id", fortuneFiveId);

  if (fortuneError) {
    throw new Error(fortuneError.message);
  }

  const { data: acceptedRows, error: acceptedError } = await supabase
    .from("user_fortune_fives")
    .select("id, odds_taken, stake_points")
    .eq("fortune_five_id", fortuneFiveId)
    .is("settled_at", null);

  if (acceptedError) {
    throw new Error(acceptedError.message);
  }

  await Promise.all(
    (acceptedRows || []).map(async (row: any) => {
      const stakePoints = Number(row.stake_points || 1);
      const oddsTaken = Number(row.odds_taken || 0);
      const returnPoints = isVoid
        ? stakePoints
        : isWon
          ? Number((oddsTaken * stakePoints).toFixed(2))
          : 0;
      const profitLossPoints = Number((returnPoints - stakePoints).toFixed(2));

      const { error } = await supabase
        .from("user_fortune_fives")
        .update({
          won: isVoid ? null : isWon,
          return_points: returnPoints,
          profit_loss_points: profitLossPoints,
          settled_at: now,
        })
        .eq("id", row.id);

      if (error) {
        throw new Error(error.message);
      }
    }),
  );

  revalidatePath("/");
  revalidatePath("/admin/fortune-on-5");
  revalidatePath("/fortune-on-5");
}


export async function updateFortuneFiveNotesAction(
  formData: FormData,
): Promise<void> {
  await requireAdmin();

  const fortuneFiveId = Number(formData.get("fortune_five_id") || 0);
  const description = String(formData.get("description") ?? "").trim();

  if (!fortuneFiveId) {
    throw new Error("Fortune on 5 multi is required.");
  }

  await serviceRolePatch(`fortune_fives?id=eq.${fortuneFiveId}`, {
    description: description || null,
  });

  revalidatePath("/admin/fortune-on-5");
  revalidatePath("/fortune-on-5");
}

export async function updateFortuneFiveLegResultAction(
  formData: FormData,
): Promise<void> {
  await requireAdmin();

  const legId = Number(formData.get("leg_id") || 0);
  const result = String(formData.get("result") ?? "pending");

  if (!legId) {
    throw new Error("Fortune on 5 leg is required.");
  }

  if (!["pending", "won", "lost", "scratched"].includes(result)) {
    throw new Error("Choose Pending, Won, Lost, or Scratched.");
  }

  const legRows = (await serviceRoleSelect(
    `fortune_five_legs?id=eq.${legId}&select=id,fortune_five_id`,
  )) as Array<{ id: number; fortune_five_id: number }> | null;

  const leg = legRows?.[0];

  if (!leg?.fortune_five_id) {
    throw new Error("Fortune on 5 leg could not be found.");
  }

  const legWon = result === "won" ? true : result === "lost" ? false : null;

  await serviceRolePatch(`fortune_five_legs?id=eq.${legId}`, {
    won: legWon,
    leg_status: result,
  });

  const allLegs = (await serviceRoleSelect(
    `fortune_five_legs?fortune_five_id=eq.${leg.fortune_five_id}&select=id,won,leg_status`,
  )) as Array<{ id: number; won: boolean | null; leg_status: string | null }> | null;

  const legs = allLegs || [];
  const now = new Date().toISOString();
  const hasLostLeg = legs.some(
    (item) => item.leg_status === "lost" || item.won === false,
  );
  const hasPendingLeg =
    legs.length !== 5 ||
    legs.some(
      (item) => !item.leg_status || item.leg_status === "pending",
    );
  const isCompleteWinningMulti = !hasLostLeg && !hasPendingLeg;

  if (hasLostLeg) {
    await serviceRolePatch(`fortune_fives?id=eq.${leg.fortune_five_id}`, {
      won: false,
      settled_at: now,
      status: "settled",
    });

    const userEntries = (await serviceRoleSelect(
      `user_fortune_fives?fortune_five_id=eq.${leg.fortune_five_id}&settled_at=is.null&select=id,stake_points`,
    )) as Array<{ id: number; stake_points: number | string | null }> | null;

    await Promise.all(
      (userEntries || []).map((entry) => {
        const stakePoints = Number(entry.stake_points || 1);

        return serviceRolePatch(`user_fortune_fives?id=eq.${entry.id}`, {
          won: false,
          return_points: 0,
          profit_loss_points: Number((-stakePoints).toFixed(2)),
          settled_at: now,
        });
      }),
    );
  } else if (isCompleteWinningMulti) {
    await serviceRolePatch(`fortune_fives?id=eq.${leg.fortune_five_id}`, {
      won: true,
      settled_at: now,
      status: "settled",
    });

    const userEntries = (await serviceRoleSelect(
      `user_fortune_fives?fortune_five_id=eq.${leg.fortune_five_id}&settled_at=is.null&select=id,odds_taken,stake_points`,
    )) as Array<{
      id: number;
      odds_taken: number | string | null;
      stake_points: number | string | null;
    }> | null;

    await Promise.all(
      (userEntries || []).map((entry) => {
        const oddsTaken = Number(entry.odds_taken || 0);
        const stakePoints = Number(entry.stake_points || 1);
        const returnPoints = Number((oddsTaken * stakePoints).toFixed(2));
        const profitLossPoints = Number((returnPoints - stakePoints).toFixed(2));

        return serviceRolePatch(`user_fortune_fives?id=eq.${entry.id}`, {
          won: true,
          return_points: returnPoints,
          profit_loss_points: profitLossPoints,
          settled_at: now,
        });
      }),
    );
  } else {
    await serviceRolePatch(`fortune_fives?id=eq.${leg.fortune_five_id}`, {
      won: null,
      settled_at: null,
      status: "active",
    });

    await serviceRolePatch(
      `user_fortune_fives?fortune_five_id=eq.${leg.fortune_five_id}`,
      {
        won: null,
        return_points: null,
        profit_loss_points: null,
        settled_at: null,
      },
    );
  }

  revalidatePath("/admin/fortune-on-5");
  revalidatePath("/fortune-on-5");
}
export async function recalculateSmartPuntPowerRatingsAction() {
  const supabase = await createClient();
  const profile = await getCurrentProfile();

  if (!profile || profile.role !== "admin") {
    return {
      success: false,
      error: "Only admins can update SmartPunt Power Ratings.",
      total: 0,
      rated: 0,
      unrated: 0,
      updated: 0,
    };
  }

  try {
    const [horses, trackStats, distanceStats, conditionStats] =
      await Promise.all([
        fetchAllRows<any>({
          getPage: async (from, to) => {
            const result = await supabase
              .from("horses")
              .select("id, horse_name, form_last_6")
              .order("id", { ascending: true })
              .range(from, to);

            return result;
          },
        }),
        fetchAllRows<any>({
          getPage: async (from, to) => {
            const result = await supabase
              .from("horse_track_stats")
              .select("horse_id, runs, wins, seconds, thirds")
              .range(from, to);

            return result;
          },
        }),
        fetchAllRows<any>({
          getPage: async (from, to) => {
            const result = await supabase
              .from("horse_distance_stats")
              .select("horse_id, runs, wins, seconds, thirds")
              .range(from, to);

            return result;
          },
        }),
        fetchAllRows<any>({
          getPage: async (from, to) => {
            const result = await supabase
              .from("horse_condition_stats")
              .select("horse_id, runs, wins, seconds, thirds")
              .range(from, to);

            return result;
          },
        }),
      ]);

    const results = buildSmartPuntPowerRatings({
      horses,
      trackStats,
      distanceStats,
      conditionStats,
    });

    const summary = summariseSmartPuntPowerRatings(results);

    const payload = results.map((result) => ({
      horse_id: result.horseId,
      power_rating: result.powerRating,
    }));

    const { data, error } = await supabase.rpc(
      "update_smartpunt_power_ratings",
      {
        ratings: payload,
      },
    );

    if (error) {
      throw new Error(error.message);
    }

    const updated =
      Array.isArray(data) && data.length > 0
        ? Number(data[0]?.updated_count || 0)
        : summary.total;

    revalidatePath("/admin/calculator-report");

    return {
      success: true,
      error: null,
      total: summary.total,
      rated: summary.rated,
      unrated: summary.unrated,
      updated,
    };
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "SmartPunt Power Ratings update failed.";

    console.error("SmartPunt Power Ratings update failed:", error);

    return {
      success: false,
      error: message,
      total: 0,
      rated: 0,
      unrated: 0,
      updated: 0,
    };
  }
}
export async function dryRunSmartPuntPowerRatingsAction() {
  const supabase = await createClient();
  const profile = await getCurrentProfile();

  if (!profile || profile.role !== "admin") {
    return {
      success: false,
      error: "Only admins can dry-run SmartPunt Power Ratings.",
      total: 0,
      rated: 0,
      unrated: 0,
      top: [],
      bottom: [],
    };
  }

  try {
    const [horses, trackStats, distanceStats, conditionStats] =
      await Promise.all([
fetchAllRows<any>({
  getPage: async (from, to) => {
    const result = await supabase
      .from("horses")
      .select("id, horse_name, form_last_6")
      .order("id", { ascending: true })
      .range(from, to);

    return result;
  },
}),
fetchAllRows<any>({
  getPage: async (from, to) => {
    const result = await supabase
      .from("horse_track_stats")
      .select("horse_id, runs, wins, seconds, thirds")
      .range(from, to);

    return result;
  },
}),
fetchAllRows<any>({
  getPage: async (from, to) => {
    const result = await supabase
      .from("horse_distance_stats")
      .select("horse_id, runs, wins, seconds, thirds")
      .range(from, to);

    return result;
  },
}),
fetchAllRows<any>({
  getPage: async (from, to) => {
    const result = await supabase
      .from("horse_condition_stats")
      .select("horse_id, runs, wins, seconds, thirds")
      .range(from, to);

    return result;
  },
}),
      ]);

    const ratings = buildSmartPuntPowerRatings({
      horses,
      trackStats,
      distanceStats,
      conditionStats,
    });

    const summary = summariseSmartPuntPowerRatings(ratings);
const distribution = [
  { band: "90-99", count: ratings.filter((r) => Number(r.powerRating) >= 90).length },
  { band: "80-89", count: ratings.filter((r) => Number(r.powerRating) >= 80 && Number(r.powerRating) <= 89).length },
  { band: "70-79", count: ratings.filter((r) => Number(r.powerRating) >= 70 && Number(r.powerRating) <= 79).length },
  { band: "60-69", count: ratings.filter((r) => Number(r.powerRating) >= 60 && Number(r.powerRating) <= 69).length },
  { band: "50-59", count: ratings.filter((r) => Number(r.powerRating) >= 50 && Number(r.powerRating) <= 59).length },
  { band: "40-49", count: ratings.filter((r) => Number(r.powerRating) >= 40 && Number(r.powerRating) <= 49).length },
  { band: "30-39", count: ratings.filter((r) => Number(r.powerRating) >= 30 && Number(r.powerRating) <= 39).length },
  { band: "20-29", count: ratings.filter((r) => Number(r.powerRating) >= 20 && Number(r.powerRating) <= 29).length },
  { band: "10-19", count: ratings.filter((r) => Number(r.powerRating) >= 10 && Number(r.powerRating) <= 19).length },
  { band: "1-9", count: ratings.filter((r) => Number(r.powerRating) >= 1 && Number(r.powerRating) <= 9).length },
];
    const ratedRatings = ratings
      .filter(
        (rating) =>
          rating.powerRating !== null &&
          rating.rawScore !== null &&
          rating.breakdown !== null,
      )
      .sort((a, b) => Number(b.powerRating) - Number(a.powerRating));

    const formatRating = (rating: (typeof ratedRatings)[number]) => ({
      horseId: rating.horseId,
      horseName: rating.horseName,
      powerRating: rating.powerRating,
      rawScore: rating.rawScore,
      breakdown: rating.breakdown,
    });

return {
  success: true,
  error: null,
  total: summary.total,
  rated: summary.rated,
  unrated: summary.unrated,
  distribution,
  top: ratedRatings.slice(0, 20).map(formatRating),
  bottom: ratedRatings.slice(-20).reverse().map(formatRating),
};
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "SmartPunt Power Ratings dry run failed.";

    console.error("SmartPunt Power Ratings dry run failed:", error);

    return {
      success: false,
      error: message,
      total: 0,
      rated: 0,
      unrated: 0,
      top: [],
      bottom: [],
    };
  }
}
