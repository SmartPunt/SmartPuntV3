import { NextResponse } from "next/server";
import { createHash, timingSafeEqual } from "node:crypto";
import { calculateMaintenancePredictions } from "@/lib/actions";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

function response(
  body: Record<string, unknown>,
  status = 200,
) {
  return NextResponse.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
    },
  });
}

export async function POST(request: Request) {
  const secret =
    process.env.SMARTPUNT_V1_AUTOMATION_SECRET;

  if (!secret || secret.length < 32) {
    return response(
      { success: false, error: "Unauthorised" },
      401,
    );
  }

  const supplied =
    request.headers.get("authorization") ?? "";

  const suppliedHash = createHash("sha256")
    .update(supplied)
    .digest();

  const expectedHash = createHash("sha256")
    .update(`Bearer ${secret}`)
    .digest();

  if (!timingSafeEqual(suppliedHash, expectedHash)) {
    return response(
      { success: false, error: "Unauthorised" },
      401,
    );
  }

  if (
    process.env.SMARTPUNT_V1_CALCULATION_TEST !== "enabled"
  ) {
    return response(
      {
        success: false,
        error: "Calculation testing is disabled",
      },
      503,
    );
  }

  let body;

  try {
    body = await request.json();
  } catch {
    return response(
      { success: false, error: "Invalid JSON request" },
      400,
    );
  }

  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    Object.keys(body).length !== 2 ||
    body.mode !== "calculation_only" ||
    !Number.isSafeInteger(body.raceId) ||
    body.raceId <= 0
  ) {
    return response(
      {
        success: false,
        error: "Invalid calculation test request",
      },
      400,
    );
  }

  try {
    const result = await calculateMaintenancePredictions(
      body.raceId,
      secret,
    );

    return response(result);
  } catch (error) {
    console.error(
      "Maintenance calculation test failed",
      error instanceof Error
        ? error.message
        : "Unknown error",
    );

    return response(
      {
        success: false,
        error: "Maintenance calculation test failed",
      },
      500,
    );
  }
}
