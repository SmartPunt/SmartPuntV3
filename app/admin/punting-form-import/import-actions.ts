"use server";

import {
  getCurrentProfile,
  isRacingOpsAdmin,
} from "@/lib/auth";

import {
  processPuntingFormMeeting,
} from "./import-core";

async function runAuthorisedImport(
  meetingId: string,
  validateOnly: boolean,
  repair = false,
  rollbackTest = false
) {
  try {
    const profile = await getCurrentProfile();

    if (!profile || !isRacingOpsAdmin(profile)) {
      return {
        success: false,
        error: "Unauthorised",
      };
    }

    return await processPuntingFormMeeting(
      meetingId,
      validateOnly,
      profile.id,
      false,
      false,
      repair,
      rollbackTest
    );
  } catch (error) {
    console.error(
      "Punting Form authorisation failed",
      error
    );

    return {
      success: false,
      error: "Unable to authorise import",
    };
  }
}

export async function validatePuntingFormMeeting(
  meetingId: string
) {
  return runAuthorisedImport(meetingId, true);
}

export async function importPuntingFormMeeting(
  meetingId: string
) {
  return runAuthorisedImport(meetingId, false);
}

export async function validatePuntingFormRunnerRepair(
  meetingId: string
) {
  return runAuthorisedImport(
    meetingId,
    true,
    true
  );
}

export async function testPuntingFormRunnerRepair(
  meetingId: string
) {
  return runAuthorisedImport(
    meetingId,
    true,
    true,
    true
  );
}

export async function repairPuntingFormRunners(
  meetingId: string,
  confirmation: string
) {
  if (confirmation !== "RESTORE_MISSING_RUNNERS") {
    return {
      success: false,
      error: "Explicit repair confirmation required",
    };
  }

  return runAuthorisedImport(
    meetingId,
    false,
    true
  );
}
