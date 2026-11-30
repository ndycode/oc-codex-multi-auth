import { describe, expect, it } from "vitest";

import {
  buildAccountIdentityIndex,
  createAccountIdentityResolver,
  findAccountIndexInIdentityIndex,
  toAccountIdentityKey,
  toAccountIdentityKeys,
} from "../lib/storage/identity.js";

const account = (overrides: Record<string, string | undefined>) => ({
  organizationId: undefined,
  accountId: undefined,
  accountUserId: undefined,
  refreshToken: "",
  ...overrides,
});

describe("storage identity keys", () => {
  it("keeps the singular identity key identical to the first ranked key", () => {
    const cases = [
      account({
        organizationId: "org",
        accountId: "workspace",
        accountUserId: "member",
        refreshToken: "refresh",
      }),
      account({ organizationId: "org", refreshToken: "refresh" }),
      account({ accountId: "workspace", refreshToken: "refresh" }),
      account({ accountUserId: "member", refreshToken: "refresh" }),
      account({ refreshToken: "refresh" }),
      account({}),
    ];

    for (const candidate of cases) {
      expect(toAccountIdentityKey(candidate)).toBe(toAccountIdentityKeys(candidate)[0]);
    }
  });

  it("matches the eager identity index across every key kind", () => {
    const accounts = [
      account({
        organizationId: "org-shared",
        accountId: "workspace-a",
        accountUserId: "member-a",
        refreshToken: "refresh-a",
      }),
      account({
        organizationId: "org-shared",
        accountId: "workspace-b",
        accountUserId: "member-b",
        refreshToken: "refresh-b",
      }),
      account({ accountId: "workspace-c", refreshToken: "refresh-c" }),
      account({ accountUserId: "member-d", refreshToken: "refresh-d" }),
      account({ refreshToken: "refresh-e" }),
    ];
    const eagerIndex = buildAccountIdentityIndex(accounts);
    const resolve = createAccountIdentityResolver(accounts);
    const keys = accounts.flatMap((candidate) => toAccountIdentityKeys(candidate));

    for (const key of keys) {
      const expected = findAccountIndexInIdentityIndex(eagerIndex, [key]);
      expect(resolve([key])).toBe(expected);
      // Repeat every lookup: the first call builds only that kind's lazy index,
      // while the second exercises the cached-index path.
      expect(resolve([key])).toBe(expected);
    }
  });

  it("preserves key priority, first-match order, misses, and repeated lookups", () => {
    const accounts = [
      account({
        organizationId: "org-a",
        accountId: "workspace-a",
        accountUserId: "member-a",
        refreshToken: "refresh-a",
      }),
      account({
        organizationId: "org-a",
        accountId: "workspace-b",
        accountUserId: "member-b",
        refreshToken: "refresh-b",
      }),
    ];
    const eagerIndex = buildAccountIdentityIndex(accounts);
    const resolve = createAccountIdentityResolver(accounts);
    const lookups = [
      ["organizationId:missing", "accountId:workspace-b", "refreshToken:refresh-a"],
      ["refreshToken:missing"],
      ["accountUserId:member-b"],
      ["seat:org-a|workspace-a|member-a"],
      ["organizationId:org-a"],
    ];

    for (const keys of lookups) {
      const expected = findAccountIndexInIdentityIndex(eagerIndex, keys);
      expect(resolve(keys)).toBe(expected);
      expect(resolve(keys)).toBe(expected);
    }
    expect(resolve(["organizationId:org-a"])).toBe(0);
    expect(resolve(["refreshToken:missing"])).toBe(-1);
  });
});
