import { describe, expect, it } from "vitest";
import { BrandError } from "@verbal/compose";
import { ProjectError } from "@verbal/core";
import { OLD_PROJECT_MESSAGE } from "@verbal/core/project-db";
import * as media from "@verbal/media";
import { failure } from "./api-errors";
import { PayloadTooLargeError } from "./http";

type DestinationExistsErrorClass = new (
  message: string,
  options: { token: string; outputPath: string },
) => Error;

/** The new error class, or a failed assertion while it is missing. */
function destinationExistsError(): DestinationExistsErrorClass {
  const exported = (media as unknown as Record<string, unknown>).DestinationExistsError;
  expect(exported, "DestinationExistsError export").toEqual(expect.any(Function));
  return exported as DestinationExistsErrorClass;
}

describe("failure", () => {
  it("maps a payload too large error to 413 with its message", () => {
    const error = new PayloadTooLargeError(10);

    expect(failure(error)).toEqual({
      status: 413,
      body: { error: "request body exceeds 10 bytes" },
    });
  });

  it("maps a brand kit error to 400", () => {
    expect(failure(new BrandError("title is required")).status).toBe(400);
  });

  it("maps an old project to 410 with its code and message", () => {
    expect(failure(new ProjectError("old-project", OLD_PROJECT_MESSAGE))).toEqual({
      status: 410,
      body: { code: "old-project", error: OLD_PROJECT_MESSAGE },
    });
  });

  it("keeps other project errors on their status without a code", () => {
    expect(failure(new ProjectError("not-found", "no project"))).toEqual({
      status: 404,
      body: { error: "no project" },
    });
  });

  it("keeps an unknown error at 500", () => {
    expect(failure(new Error("boom")).status).toBe(500);
  });

  it("maps a destination-exists error to 409 with token and outputPath (S8a)", () => {
    const DestinationExistsError = destinationExistsError();
    const error = new DestinationExistsError(
      "Choose a different name, or replace the file that is already there.",
      { token: "tok-1", outputPath: "/out/final.mp4" },
    );

    expect(error.message.toLowerCase()).not.toContain("already exists");
    expect(failure(error)).toEqual({
      status: 409,
      body: {
        code: "destination-exists",
        error: "Choose a different name, or replace the file that is already there.",
        token: "tok-1",
        outputPath: "/out/final.mp4",
      },
    });
  });
});
