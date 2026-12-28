import { join, sep } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DeleteTreeError } from "../util/delete-tree";
import { describeDeleteFailure } from "./git-service";

/**
 * Maintenance sets `lead` in bold, and only finds it at the start of `message`
 * (`Reason` in MaintenanceProblem.tsx). A message worded any other way still
 * type-checks and reads well here, and loses its emphasis on screen.
 */
const root = join(sep, "work", "acme-tap");
const failure = (code: string | undefined, item: string) =>
  new DeleteTreeError(
    root,
    join(root, item),
    Object.assign(new Error("raw reason"), code === undefined ? {} : { code }),
    3
  );

const expectOpensWithLead = (cause: unknown, registered: boolean): void => {
  const { lead, message, detail } = describeDeleteFailure(root, cause, registered);
  expect(lead).toBeTruthy();
  expect(message.startsWith(lead!)).toBe(true);
  // What the lead leaves out is still one click away.
  expect(detail).toContain("raw reason");
};

describe("why a worktree could not be deleted", () => {
  it("opens with the phrase the dialog sets in bold, whatever stopped it", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("EACCES", "EPERM", "EBUSY", "ETXTBSY", "ENOTEMPTY", "EROFS", "EIO", undefined),
        fc.constantFrom("", "installer.bin", join(".local", "cache", "installer.bin")),
        fc.boolean(),
        (code, item, registered) => expectOpensWithLead(failure(code, item), registered)
      ),
      { numRuns: 60 }
    );
  });

  it("opens with it for an error the delete itself did not raise", () => {
    expectOpensWithLead(new Error("raw reason"), true);
    expectOpensWithLead(new Error("raw reason"), false);
  });

  it("names permission and the file for a locked file", () => {
    const { lead, message } = describeDeleteFailure(root, failure("EPERM", "installer.bin"));
    expect(lead).toBe("Permission denied");
    expect(message).toBe("Permission denied: couldn’t delete installer.bin. It is read-only or in use.");
  });
});
