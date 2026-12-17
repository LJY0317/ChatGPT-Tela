import { describe, expect, test } from "bun:test";
import { browserProfileIdentity } from "./profile";

describe("Persistent browser profile partitions", () => {
  test("stable local profile ids map to stable persistent partitions", () => {
    const first = browserProfileIdentity("profile-1");
    const replay = browserProfileIdentity("profile-1");
    const other = browserProfileIdentity("profile-2");

    expect(first).toEqual(replay);
    expect(first.partition).toMatch(/^persist:chatgpt-tela-[a-f0-9]{24}$/);
    expect(other.partition).not.toBe(first.partition);
  });

  test("profile display/path hazards never become partition names", () => {
    const identity = browserProfileIdentity("  Work / Profile : 1  ");
    expect(identity.profileId).toBe("Work / Profile : 1");
    expect(identity.partition).not.toContain("Work");
    expect(() => browserProfileIdentity("bad\u0000profile")).toThrow("profile id is invalid");
  });
});
