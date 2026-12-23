import { NextResponse } from "next/server";
import {
  createHash,
  timingSafeEqual,
} from "node:crypto";

import {
  processPuntingFormMeeting,
} from "@/app/admin/punting-form-import/import-core";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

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
    return NextResponse.json(
      {
        success: false,
        error: "Unauthorised",
      },
      { status: 401 }
    );
  }

  const actorId =
    process.env.SMARTPUNT_V1_AUTOMATION_ACTOR_ID;

  if (!actorId) {
    return NextResponse.json(
      {
        success: false,
        error: "Automation actor not configured",
      },
      { status: 503 }
    );
  }

  try {

    const body = await request.json();

    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      !["validate", "import"].includes(body.mode) ||
      typeof body.meetingId !== "string" ||
      !/^[1-9]\d{0,17}$/.test(body.meetingId) ||
      (
        body.recovery !== undefined &&
        typeof body.recovery !== "boolean"
      )
    ) {
      return NextResponse.json(
        {
          success: false,
          error: "Invalid automation request",
        },
        { status: 400 }
      );
    }

    const validateOnly =
      body.mode === "validate";

    const sameDayRecovery =
      body.recovery === true;

    const automaticRequest =
      body.automatic === true;

    // Recovery is only available to the
    // authenticated automation controller.

    if (sameDayRecovery && !automaticRequest) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Automatic request required for same-day recovery",
        },
        { status: 400 }
      );
    }

    if (!validateOnly) {

      const allowedMeetingIds = new Set(
        (
          process.env.SMARTPUNT_V1_ALLOWED_IMPORT_MEETING_IDS ??
          process.env.SMARTPUNT_V1_ALLOWED_IMPORT_MEETING_ID ??
          ""
        )
          .split(",")
          .map((id) => id.trim())
          .filter(
            (id) => /^[1-9]\d{0,17}$/.test(id)
          )
      );

      const automaticImportEnabled =
        process.env.SMARTPUNT_V1_AUTO_IMPORT
          === "enabled";

      const controlledMeetingId = (
        process.env.SMARTPUNT_V1_CONTROLLED_MEETING_ID
          ?? ""
      ).trim();

      if (
        automaticRequest &&
        controlledMeetingId &&
        !/^[1-9]\d{0,17}$/.test(controlledMeetingId)
      ) {
        return NextResponse.json(
          {
            success: false,
            error:
              "Invalid server-side controlled meeting configuration",
          },
          { status: 503 }
        );
      }

      if (
        automaticRequest &&
        automaticImportEnabled &&
        controlledMeetingId
      ) {
        return NextResponse.json(
          {
            success: false,
            error: "Conflicting automatic import modes",
          },
          { status: 503 }
        );
      }

      // Recovery requires its own activation
      // as well as normal automatic import mode.

      if (
        sameDayRecovery &&
        (
          !automaticImportEnabled ||
          controlledMeetingId ||
          process.env.SMARTPUNT_V1_SAME_DAY_RECOVERY
            !== "enabled"
        )
      ) {
        return NextResponse.json(
          {
            success: false,
            error:
              "Same-day recovery execution is not enabled",
          },
          { status: 503 }
        );
      }

      const automaticImportAuthorised =
        controlledMeetingId
          ? body.meetingId === controlledMeetingId
          : automaticImportEnabled;

      if (
        automaticRequest
          ? !automaticImportAuthorised
          : !allowedMeetingIds.has(body.meetingId)
      ) {
        return NextResponse.json(
          {
            success: false,
            error:
              "Permanent automated import is not authorised for this meeting",
          },
          { status: 400 }
        );
      }

      const requiredConfirmation =
        sameDayRecovery
          ? "RECOVER_SAME_DAY_DRAFT_RACES_ONLY"
          : "CREATE_DRAFT_RACES_ONLY";

      if (
        body.confirmation !== requiredConfirmation
      ) {
        return NextResponse.json(
          {
            success: false,
            error:
              "Permanent import confirmation missing",
          },
          { status: 400 }
        );
      }
    }

    const result = await processPuntingFormMeeting(
      body.meetingId,
      validateOnly,
      actorId,
      true,
      automaticRequest,
      false,
      false,
      sameDayRecovery
    );

    const automationMode = sameDayRecovery
      ? validateOnly
        ? "SAME_DAY_RECOVERY_VALIDATION_ONLY"
        : "SAME_DAY_RECOVERY_DRAFT_IMPORT"
      : validateOnly
        ? "VALIDATION_ONLY"
        : "CONTROLLED_DRAFT_IMPORT";

    return NextResponse.json(
      {
        ...result,
        automation_mode: automationMode,
        provider_meeting_id: body.meetingId,
      },
      {
        status: result.success ? 200 : 422,
        headers: {
          "Cache-Control": "no-store",
        },
      }
    );

  } catch (error) {

    console.error(
      "Automation request failed",
      error
    );

    return NextResponse.json(
      {
        success: false,
        error: "Automation request failed",
      },
      { status: 500 }
    );
  }
}
