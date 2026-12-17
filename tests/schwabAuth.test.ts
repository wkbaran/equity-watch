import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readAuthState } from "../src/providers/authState.js";
import { SchwabAuth, SchwabAuthError } from "../src/providers/schwab.js";

const DEAD =
  '{"error":"unsupported_token_type","error_description":"400 Bad Request: \\"{\\"error_description\\":\\"Refresh token is invalid, expired or revoked\\",\\"error\\":\\"invalid_grant\\"}\\""}';

function tokenFile(state: { accessToken: string; refreshToken: string; accessTokenExpiresAt: number }): string {
  const path = join(mkdtempSync(join(tmpdir(), "schwab-auth-")), "schwab_tokens.json");
  writeFileSync(path, JSON.stringify(state));
  return path;
}

const now = () => Date.now() / 1000;

/** A token endpoint that accepts only `live` as a refresh token. */
function tokenEndpoint(live: () => string) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: { body: URLSearchParams }) => {
      const used = init.body.get("refresh_token")!;
      calls.push(used);
      if (used !== live()) return new Response(DEAD, { status: 400 });
      return Response.json({ access_token: `access-from-${used}`, refresh_token: used, expires_in: 1800 });
    })
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("SchwabAuth follows the token file", () => {
  it("uses a login written after it was constructed, rather than its stale refresh token", async () => {
    const path = tokenFile({ accessToken: "old", refreshToken: "old-refresh", accessTokenExpiresAt: now() - 10 });
    const auth = new SchwabAuth("key", "secret", path);
    const calls = tokenEndpoint(() => "new-refresh");

    // schwab-login in another process, days later.
    writeFileSync(path, JSON.stringify({ accessToken: "new", refreshToken: "new-refresh", accessTokenExpiresAt: now() - 10 }));

    await expect(auth.getAccessToken()).resolves.toBe("access-from-new-refresh");
    expect(calls).toEqual(["new-refresh"]);
    expect(readAuthState(path).expiredSince).toBeNull();
  });

  it("takes a still-valid access token another process just refreshed, without refreshing", async () => {
    const path = tokenFile({ accessToken: "old", refreshToken: "r", accessTokenExpiresAt: now() - 10 });
    const auth = new SchwabAuth("key", "secret", path);
    const calls = tokenEndpoint(() => "r");
    writeFileSync(path, JSON.stringify({ accessToken: "fresh", refreshToken: "r", accessTokenExpiresAt: now() + 1800 }));

    await expect(auth.getAccessToken()).resolves.toBe("fresh");
    expect(calls).toEqual([]);
  });

  it("does not mark the login expired when a login lands while its refresh is in flight", async () => {
    const path = tokenFile({ accessToken: "old", refreshToken: "old-refresh", accessTokenExpiresAt: now() - 10 });
    const auth = new SchwabAuth("key", "secret", path);
    let live = "old-refresh";
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: { body: URLSearchParams }) => {
        const used = init.body.get("refresh_token")!;
        calls.push(used);
        if (calls.length === 1) {
          // The login replaces the token between our read and Schwab's answer.
          live = "new-refresh";
          writeFileSync(path, JSON.stringify({ accessToken: "new", refreshToken: "new-refresh", accessTokenExpiresAt: now() - 10 }));
        }
        if (used !== live) return new Response(DEAD, { status: 400 });
        return Response.json({ access_token: `access-from-${used}`, refresh_token: used, expires_in: 1800 });
      })
    );

    await expect(auth.getAccessToken()).resolves.toBe("access-from-new-refresh");
    expect(calls).toEqual(["old-refresh", "new-refresh"]);
    expect(readAuthState(path).expiredSince).toBeNull();
  });

  it("still marks a genuinely expired login, once", async () => {
    const path = tokenFile({ accessToken: "a", refreshToken: "dead", accessTokenExpiresAt: now() - 10 });
    const auth = new SchwabAuth("key", "secret", path);
    const calls = tokenEndpoint(() => "something-else");

    const err = await auth.getAccessToken().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SchwabAuthError);
    expect((err as SchwabAuthError).expired).toBe(true);
    expect(calls).toEqual(["dead"]);
    expect(readAuthState(path).expiredSince).not.toBeNull();
  });

  it("keeps what it holds when the file is mid-write", async () => {
    const path = tokenFile({ accessToken: "held", refreshToken: "r", accessTokenExpiresAt: now() + 1800 });
    const auth = new SchwabAuth("key", "secret", path);
    writeFileSync(path, '{"accessToken": "ha');

    await expect(auth.getAccessToken()).resolves.toBe("held");
    expect(readFileSync(path, "utf-8")).toBe('{"accessToken": "ha');
  });
});
