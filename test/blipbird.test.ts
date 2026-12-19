import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchBookmarks, fetchUserAbout, fetchUserTweets, getMonitoredUsers, searchTweets, twitterBackend } from "../src/twitter.js";

describe("Blipbird reads", () => {
  beforeEach(() => {
    vi.stubEnv("TWITTER_BACKEND", "blipbird");
    vi.stubEnv("BLIPBIRD_API_KEY", "new");
    vi.stubEnv("TWITTER_API_KEY", "legacy");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("binds a separate key to the search host and preserves opaque cursors", async () => {
    const request = vi.fn(async (url: URL, init: RequestInit) => {
      expect(url.origin + url.pathname).toBe("https://api.blipbird.com/twitter/tweet/advanced_search");
      expect(url.searchParams.get("query")).toBe("from:demo & #news");
      expect(url.searchParams.get("cursor")).toBe(" +/=");
      expect(url.searchParams.get("queryType")).toBe("Latest");
      expect(init.redirect).toBe("error");
      expect(new Headers(init.headers).get("x-api-key")).toBe("new");
      return Response.json({ tweets: [], has_next_page: true, next_cursor: "next" });
    });
    vi.stubGlobal("fetch", request);
    expect((await searchTweets("from:demo & #news", "legacy", " +/=")).nextCursor).toBe("next");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("reads nested timelines and rejects error envelopes", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({ data: { tweets: [] }, has_next_page: true, next_cursor: "2" }))
      .mockResolvedValueOnce(Response.json({ status: "error", tweets: [] })));
    expect((await fetchUserTweets("demo", "legacy")).nextCursor).toBe("2");
    await expect(searchTweets("test", "legacy")).rejects.toThrow(/search response/);
  });

  it("rejects unsupported tools locally and never borrows an old key", async () => {
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    await expect(fetchBookmarks("cookie", "legacy")).rejects.toThrow(/does not support/);
    await expect(getMonitoredUsers("legacy")).rejects.toThrow(/does not support/);
    await expect(fetchUserAbout("demo", "legacy")).rejects.toThrow(/does not support/);
    vi.stubEnv("BLIPBIRD_API_KEY", "  ");
    await expect(searchTweets("test", "legacy")).rejects.toThrow(/BLIPBIRD_API_KEY/);
    expect(request).not.toHaveBeenCalled();
  });

  it("leaves existing selections alone and does not retry a 410 on a new host", async () => {
    vi.stubEnv("TWITTER_BACKEND", "xquik");
    expect(twitterBackend()).toBe("xquik");
    vi.stubEnv("TWITTER_BACKEND", "twitterapi");
    const request = vi.fn(async () => new Response(null, { status: 410 }));
    vi.stubGlobal("fetch", request);
    await expect(searchTweets("test", "legacy")).rejects.toThrow(/410/);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(expect.stringContaining("https://api.twitterapi.io/"), expect.objectContaining({
      headers: { "x-api-key": "legacy" },
    }));
  });
});
