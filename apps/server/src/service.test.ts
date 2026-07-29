import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db, type Realm } from "#db";
import {
  executeRealmAction,
  findRealm,
  loadConfiguredRealms,
} from "#service";

const githubRealm: Realm = {
  id: "c90a4ed4-88e5-4430-aa07-6e34f92611e4",
  name: "github",
  domain: "https://api.github.com",
  apikey: "test-key",
  allow: {
    GET: ["repos/.*", "users/octocat"],
  },
};

const addGithubRealm = () => {
  db.set(githubRealm.name, githubRealm);
};

beforeEach(() => {
  db.clear();
});

describe("executeRealmAction", () => {
  it("rejects invalid action input before calling upstream", async () => {
    const fetcher = vi.fn<typeof fetch>();

    const result = await executeRealmAction(
      "github",
      { action: "repos/octocat/example" },
      fetcher,
    );

    expect(result).toMatchObject({
      kind: "json",
      status: 422,
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("returns not found for an unknown realm", async () => {
    const fetcher = vi.fn<typeof fetch>();

    const result = await executeRealmAction(
      "missing",
      { action: "repos/octocat/example", method: "GET" },
      fetcher,
    );

    expect(result).toEqual({
      kind: "json",
      status: 404,
      body: { error: "Realm not found" },
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects actions that do not match the method allowlist", async () => {
    addGithubRealm();
    const fetcher = vi.fn<typeof fetch>();

    const result = await executeRealmAction(
      "github",
      { action: "users/other", method: "GET" },
      fetcher,
    );

    expect(result).toEqual({
      kind: "json",
      status: 403,
      body: { error: "Action is not allowed for this realm" },
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("proxies matching actions with credentials and redirects disabled", async () => {
    addGithubRealm();
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('{"ok":true}', {
        status: 202,
        headers: {
          "content-type": "application/json",
        },
      }),
    );

    const result = await executeRealmAction(
      "github",
      {
        action: "/repos/octocat/Spoon-Knife/issues",
        method: "GET",
      },
      fetcher,
    );

    expect(fetcher).toHaveBeenCalledWith(
      "https://api.github.com/repos/octocat/Spoon-Knife/issues",
      {
        method: "GET",
        headers: {
          Authorization: "Bearer test-key",
        },
        redirect: "error",
      },
    );
    expect(result).toEqual({
      kind: "upstream",
      status: 202,
      body: '{"ok":true}',
      contentType: "application/json",
    });
  });

  it("returns bad gateway when the upstream request fails", async () => {
    addGithubRealm();
    const fetcher = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new TypeError("redirect blocked"));

    const result = await executeRealmAction(
      "github",
      { action: "repos/octocat/example", method: "GET" },
      fetcher,
    );

    expect(result).toEqual({
      kind: "json",
      status: 502,
      body: { error: "Unable to reach upstream service" },
    });
  });
});

describe("loadConfiguredRealms", () => {
  it("loads realms and resolves credentials from the environment", () => {
    const configFile = fileURLToPath(
      new URL("../realms.example.json", import.meta.url),
    );

    loadConfiguredRealms(configFile, {
      GITHUB_API_KEY: "configured-key",
    });

    expect(findRealm("github")).toMatchObject({
      name: "github",
      domain: "https://api.github.com",
      apikey: "configured-key",
      allow: {
        GET: ["repos/.*"],
      },
    });
  });

  it("rejects invalid allowlist regular expressions", () => {
    const configFile = fileURLToPath(
      new URL("../tests/fixtures/invalid-regex.json", import.meta.url),
    );

    expect(() => loadConfiguredRealms(configFile, {})).toThrow(
      "Invalid action regular expression",
    );
  });
});
