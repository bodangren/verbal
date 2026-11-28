import { describe, expect, it } from "vitest";
import { BrandError } from "@verbal/compose";
import { ProjectError } from "@verbal/core";
import { OLD_PROJECT_MESSAGE } from "@verbal/core/project-db";
import { failure } from "./api-errors";
import { PayloadTooLargeError } from "./http";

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
});
