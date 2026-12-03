
import { NextResponse } from "next/server";
import { createHash, timingSafeEqual } from "node:crypto";
import { createClient } from "@supabase/supabase-js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

function response(
  body: Record<string, unknown>,
  status = 200
) {
  return NextResponse.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
    },
  });
}

function authorised(request: Request): boolean {
  const secret =
    process.env.SMARTPUNT_V1_AUTOMATION_SECRET;

  if (!secret || secret.length < 32) {
    return false;
  }

  const supplied =
    request.headers.get("authorization") ?? "";

  const expected = `Bearer ${secret}`;

  const suppliedHash = createHash("sha256")
    .update(supplied)
    .digest();

  const expectedHash = createHash("sha256")
    .update(expected)
    .digest();

  return timingSafeEqual(
    suppliedHash,
    expectedHash
  );
}

export async function POST(request: Request) {
  if (!authorised(request)) {
    return response(
      {
        success: false,
        error: "Unauthorised",
      },
      401
    );
  }

  try {
    let body;

    try {
      body = await request.json();
    } catch {
      return response(
        {
          success: false,
          error: "Invalid JSON request",
        },
        400
      );
    }

    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      Object.keys(body).length !== 2 ||
      body.mode !== "read_only" ||
      typeof body.meetingDate !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(
        body.meetingDate
      )
    ) {
      return response(
        {
          success: false,
          error: "Invalid maintenance request",
        },
        400
      );
    }

    const todayPerth = new Intl.DateTimeFormat(
      "sv-SE",
      {
        timeZone: "Australia/Perth",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }
    ).format(new Date());

    if (body.meetingDate !== todayPerth) {
      return response(
        {
          success: false,
          error:
            "Maintenance retrieval is restricted to today's Perth meeting date",
        },
        400
      );
    }

    const url =
      process.env.NEXT_PUBLIC_SUPABASE_URL;

    const serviceKey =
      process.env.SUPABASE_SERVICE_ROLE_KEY;

    if (!url || !serviceKey) {
      return response(
        {
          success: false,
          error:
            "V1 backend database connection not configured",
        },
        503
      );
    }

    if (
      new URL(url).hostname !==
      "fmjzbtnvusbzmdwxzxlu.supabase.co"
    ) {
      return response(
        {
          success: false,
          error: "Unexpected V1 database destination",
        },
        503
      );
    }

    const supabase = createClient(
      url,
      serviceKey,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      }
    );

    const { data, error } = await supabase.rpc(
      "smartpunt_maintenance_read_state",
      {
        p_meeting_date: body.meetingDate,
      }
    );

    if (error) {
      console.error(
        "Maintenance state retrieval failed",
        error.code
      );

      return response(
        {
          success: false,
          error: "Maintenance state retrieval failed",
        },
        502
      );
    }

    if (
      !data ||
      typeof data !== "object" ||
      Array.isArray(data) ||
      data.mode !== "READ_ONLY" ||
      data.execution_authorised !== false ||
      data.database_writes !== 0 ||
      data.calculator_recalculations !== 0 ||
      data.meeting_date !== body.meetingDate ||
      !Array.isArray(data.meetings) ||
      !Array.isArray(data.races) ||
      !Array.isArray(data.runners) ||
      typeof data.retrieved_at_utc !== "string" ||
      !Number.isFinite(
        Date.parse(data.retrieved_at_utc)
      )
    ) {
      return response(
        {
          success: false,
          error: "Invalid maintenance state response",
        },
        502
      );
    }

    return response({
      success: true,
      automation_mode: "READ_ONLY_MAINTENANCE",
      ...data,
    });

  } catch {
    console.error(
      "Maintenance read-only request failed"
    );

    return response(
      {
        success: false,
        error: "Maintenance request failed",
      },
      500
    );
  }
}
