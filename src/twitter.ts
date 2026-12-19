import { execFile } from "node:child_process";
import { createWriteStream, unlinkSync, existsSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { transcribe, renderTranscript, type TranscriptResult } from "./transcribe.js";
import { cacheVideo, getCachedVideoPath } from "./video-cache.js";
import { fetchWithRetry } from "./http.js";

const TWITTER_API_BASE = "https://api.twitterapi.io";
const TWEETS_ENDPOINT = `${TWITTER_API_BASE}/twitter/tweets`;
const THREAD_ENDPOINT = `${TWITTER_API_BASE}/twitter/tweet/thread_context`;
const ARTICLE_ENDPOINT = `${TWITTER_API_BASE}/twitter/article`;
const USER_INFO_ENDPOINT = `${TWITTER_API_BASE}/twitter/user/info`;
const USER_TWEETS_ENDPOINT = `${TWITTER_API_BASE}/twitter/user/last_tweets`;
const USER_FOLLOWERS_ENDPOINT = `${TWITTER_API_BASE}/twitter/user/followers`;
const USER_FOLLOWING_ENDPOINT = `${TWITTER_API_BASE}/twitter/user/followings`;
const TWEET_REPLIES_ENDPOINT = `${TWITTER_API_BASE}/twitter/tweet/replies`;
const TWEET_QUOTES_ENDPOINT = `${TWITTER_API_BASE}/twitter/tweet/quotes`;
const TWEET_RETWEETERS_ENDPOINT = `${TWITTER_API_BASE}/twitter/tweet/retweeters`;
const SEARCH_ENDPOINT = `${TWITTER_API_BASE}/twitter/tweet/advanced_search`;
const TRENDS_ENDPOINT = `${TWITTER_API_BASE}/twitter/trends`;
const USER_ABOUT_ENDPOINT = `${TWITTER_API_BASE}/twitter/user_about`;
const USER_MENTIONS_ENDPOINT = `${TWITTER_API_BASE}/twitter/user/mentions`;
const USER_SEARCH_ENDPOINT = `${TWITTER_API_BASE}/twitter/user/search`;
const VERIFIED_FOLLOWERS_ENDPOINT = `${TWITTER_API_BASE}/twitter/user/verifiedFollowers`;
const CHECK_FOLLOW_ENDPOINT = `${TWITTER_API_BASE}/twitter/user/check_follow_relationship`;
const TWEET_REPLIES_V2_ENDPOINT = `${TWITTER_API_BASE}/twitter/tweet/replies/v2`;
const LIST_TIMELINE_ENDPOINT = `${TWITTER_API_BASE}/twitter/list/tweets_timeline`;
const LIST_MEMBERS_ENDPOINT = `${TWITTER_API_BASE}/twitter/list/members`;
const COMMUNITY_TWEETS_ENDPOINT = `${TWITTER_API_BASE}/twitter/community/tweets`;
const COMMUNITY_INFO_ENDPOINT = `${TWITTER_API_BASE}/twitter/community/info`;
const SPACE_DETAIL_ENDPOINT = `${TWITTER_API_BASE}/twitter/spaces/detail`;
const MONITOR_ADD_ENDPOINT = `${TWITTER_API_BASE}/oapi/x_user_stream/add_user_to_monitor_tweet`;
const MONITOR_LIST_ENDPOINT = `${TWITTER_API_BASE}/oapi/x_user_stream/get_user_to_monitor_tweet`;
const MONITOR_REMOVE_ENDPOINT = `${TWITTER_API_BASE}/oapi/x_user_stream/remove_user_to_monitor_tweet`;
const FILTER_ADD_ENDPOINT = `${TWITTER_API_BASE}/oapi/tweet_filter/add_rule`;
const FILTER_LIST_ENDPOINT = `${TWITTER_API_BASE}/oapi/tweet_filter/get_rules`;
const FILTER_UPDATE_ENDPOINT = `${TWITTER_API_BASE}/oapi/tweet_filter/update_rule`;
const FILTER_DELETE_ENDPOINT = `${TWITTER_API_BASE}/oapi/tweet_filter/delete_rule`;
const BOOKMARKS_ENDPOINT = `${TWITTER_API_BASE}/twitter/bookmarks_v2`;
const XQUIK_API_BASE = (process.env.XQUIK_BASE_URL ?? "https://xquik.com/api/v1").replace(/\/+$/, "");

/** Exported for tests. */
export function twitterBackend(): "twitterapi" | "xquik" | "blipbird" {
  const configured = process.env.TWITTER_BACKEND?.toLowerCase();
  if (configured === "blipbird") return "blipbird";
  if (configured === "xquik") return "xquik";
  if (!process.env.TWITTER_API_KEY && process.env.XQUIK_API_KEY) return "xquik";
  return "twitterapi";
}

// Only these reads share the wire format. Never forward a login cookie or a
// monitoring/filter request, even if a legacy key is also configured.
const blipbirdReads = new Set([
  TWEETS_ENDPOINT, THREAD_ENDPOINT, ARTICLE_ENDPOINT, USER_INFO_ENDPOINT,
  USER_TWEETS_ENDPOINT, USER_FOLLOWERS_ENDPOINT, USER_FOLLOWING_ENDPOINT,
  TWEET_REPLIES_ENDPOINT, TWEET_QUOTES_ENDPOINT, TWEET_RETWEETERS_ENDPOINT,
  SEARCH_ENDPOINT, TRENDS_ENDPOINT, USER_MENTIONS_ENDPOINT, USER_SEARCH_ENDPOINT,
  VERIFIED_FOLLOWERS_ENDPOINT, CHECK_FOLLOW_ENDPOINT,
]);

async function fetchTwitter(input: string, init: RequestInit): Promise<Response> {
  if (twitterBackend() !== "blipbird") return fetchWithRetry(input, init);

  const url = new URL(input);
  if ((init.method ?? "GET") !== "GET" || !blipbirdReads.has(url.origin + url.pathname)) {
    throw new Error(`Blipbird backend does not support ${url.pathname}`);
  }
  const key = process.env.BLIPBIRD_API_KEY?.trim();
  if (!key) throw new Error("The Blipbird backend requires BLIPBIRD_API_KEY");
  url.hostname = "api.blipbird.com";
  if (url.pathname === "/twitter/tweet/advanced_search") url.searchParams.set("queryType", "Latest");
  return fetchWithRetry(url, { headers: { "x-api-key": key }, redirect: "error" });
}

function usingXquik(): boolean {
  return twitterBackend() === "xquik";
}

function xquikApiKey(fallback: string): string {
  return process.env.XQUIK_API_KEY ?? fallback;
}

function requireTwitterApi(apiKey: string): string {
  if (!usingXquik()) return apiKey;
  if (process.env.TWITTER_API_KEY) return process.env.TWITTER_API_KEY;
  throw new Error("This tool requires TWITTER_API_KEY. Xquik supports the overlapping read, search, profile, follow, and trends tools.");
}

function xquikUrl(path: string, params: Record<string, string | number | boolean | undefined> = {}): string {
  const url = new URL(`${XQUIK_API_BASE}/${path.replace(/^\/+/, "")}`);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") {
      url.searchParams.set(key, String(value));
    }
  }
  return url.toString();
}

async function fetchXquikJson<T>(
  path: string,
  apiKey: string,
  params?: Record<string, string | number | boolean | undefined>
): Promise<T> {
  const response = await fetchWithRetry(xquikUrl(path, params), {
    headers: { "x-api-key": xquikApiKey(apiKey) },
  });
  if (!response.ok) {
    throw new Error(`Xquik API error: ${response.status} ${await response.text()}`);
  }
  return await response.json() as T;
}

export interface TweetMediaVariant {
  bitrate?: number;
  content_type: string;
  url: string;
}

export interface TweetMedia {
  type: "video" | "photo";
  media_url_https: string;
  video_info?: {
    duration_millis: number;
    variants: TweetMediaVariant[];
  };
}

export interface TweetEntities {
  urls?: Array<{ expanded_url?: string }>;
}

export interface TweetAuthor {
  userName: string;
  name: string;
  profilePicture: string;
  followers: number;
}

export interface Tweet {
  id: string;
  url: string;
  text: string;
  createdAt: string;
  likeCount: number;
  retweetCount: number;
  replyCount: number;
  viewCount: number;
  bookmarkCount: number;
  lang: string;
  author: TweetAuthor;
  extendedEntities?: { media?: TweetMedia[] };
  entities?: TweetEntities;
  quoted_tweet?: Tweet | null;
  isQuote: boolean;
}

export interface XquikUser {
  id?: string;
  username?: string;
  userName?: string;
  screen_name?: string;
  name?: string;
  description?: string;
  followers?: number;
  followers_count?: number;
  following?: number;
  friends_count?: number;
  statusesCount?: number;
  statuses_count?: number;
  listedCount?: number;
  listed_count?: number;
  createdAt?: string;
  created_at?: string;
  verified?: boolean;
  isBlueVerified?: boolean;
  profilePicture?: string;
  profile_image_url_https?: string;
  coverPicture?: string;
  profile_banner_url?: string;
  location?: string;
  website?: string;
  url?: string;
}

export interface XquikMedia {
  type?: string;
  mediaUrl?: string;
  url?: string;
  durationMillis?: number;
  videoVariants?: Array<{ bitrate?: number; contentType?: string; url?: string }>;
}

export interface XquikTweet {
  id?: string;
  url?: string;
  text?: string;
  createdAt?: string;
  likeCount?: number;
  retweetCount?: number;
  replyCount?: number;
  quoteCount?: number;
  viewCount?: number;
  bookmarkCount?: number;
  lang?: string;
  author?: XquikUser;
  media?: XquikMedia[];
  entities?: TweetEntities;
  quoted_tweet?: XquikTweet | Tweet | null;
  isQuoteStatus?: boolean;
}

export interface ProcessedTweet {
  id: string;
  url: string;
  text: string;
  author: {
    username: string;
    name: string;
    followers: number;
  };
  metrics: {
    likes: number;
    retweets: number;
    replies: number;
    views: number;
    bookmarks: number;
  };
  createdAt: string;
  language: string;
  media: ProcessedMedia[];
  quotedTweet?: ProcessedTweet;
  videoTranscription?: string;
  threadTweets?: ProcessedTweet[];
  articleContent?: string;
  articleTitle?: string;
}

export interface ProcessedMedia {
  type: "video" | "photo";
  url: string;
  thumbnailUrl?: string;
  durationMs?: number;
  videoUrl?: string;
}

export function extractTweetId(input: string): string {
  const match = input.match(/(?:twitter\.com|x\.com)\/\w+\/status\/(\d+)/);
  if (match) return match[1];
  if (/^\d+$/.test(input)) return input;
  throw new Error(`Cannot extract tweet ID from: ${input}`);
}

function getBestVideoUrl(videoInfo: TweetMedia["video_info"]): string | null {
  if (!videoInfo?.variants) return null;
  const mp4s = videoInfo.variants
    .filter((v): v is TweetMediaVariant & { bitrate: number } =>
      v.content_type === "video/mp4" && v.bitrate !== undefined
    )
    .sort((a, b) => b.bitrate - a.bitrate);
  return mp4s[0]?.url ?? null;
}

function processMedia(media: TweetMedia[]): ProcessedMedia[] {
  return media.map((m) => {
    const processed: ProcessedMedia = {
      type: m.type,
      url: m.media_url_https,
    };
    if (m.type === "video" && m.video_info) {
      processed.thumbnailUrl = m.media_url_https;
      processed.durationMs = m.video_info.duration_millis;
      processed.videoUrl = getBestVideoUrl(m.video_info) ?? undefined;
    }
    return processed;
  });
}

function processTweet(tweet: Tweet): ProcessedTweet {
  const media = tweet.extendedEntities?.media
    ? processMedia(tweet.extendedEntities.media)
    : [];

  const processed: ProcessedTweet = {
    id: tweet.id,
    url: tweet.url,
    text: tweet.text,
    author: {
      username: tweet.author.userName,
      name: tweet.author.name,
      followers: tweet.author.followers,
    },
    metrics: {
      likes: tweet.likeCount,
      retweets: tweet.retweetCount,
      replies: tweet.replyCount,
      views: tweet.viewCount,
      bookmarks: tweet.bookmarkCount,
    },
    createdAt: tweet.createdAt,
    language: tweet.lang,
    media,
  };

  if (tweet.isQuote && tweet.quoted_tweet) {
    processed.quotedTweet = processTweet(tweet.quoted_tweet);
  }

  return processed;
}


async function downloadVideo(videoUrl: string): Promise<string> {
  const filePath = join(tmpdir(), `media-mcp-${randomUUID()}.mp4`);
  const response = await fetchWithRetry(videoUrl, undefined, { timeoutMs: 300000, retries: 2 });
  if (!response.ok || !response.body) {
    throw new Error(`Failed to download video: ${response.status}`);
  }
  const nodeStream = Readable.fromWeb(response.body as any);
  const fileStream = createWriteStream(filePath);
  await pipeline(nodeStream, fileStream);
  return filePath;
}

function extractAudio(videoPath: string): Promise<string> {
  const audioPath = videoPath.replace(".mp4", ".wav");
  return new Promise((resolve, reject) => {
    execFile(
      "ffmpeg",
      [
        "-i", videoPath,
        "-ar", "16000",
        "-ac", "1",
        "-c:a", "pcm_s16le",
        "-y",
        audioPath,
      ],
      { timeout: 120000 },
      (error) => {
        if (error) reject(new Error(`ffmpeg failed: ${error.message}`));
        else resolve(audioPath);
      }
    );
  });
}

function cleanup(...paths: string[]) {
  for (const p of paths) {
    try { if (existsSync(p)) unlinkSync(p); } catch {}
  }
}

export async function transcribeVideo(
  videoUrl: string,
  modelPath: string,
  language?: string
): Promise<string> {
  const result = await transcribeVideoStructured(videoUrl, modelPath, language);
  return renderTranscript(result);
}

export async function transcribeVideoStructured(
  videoUrl: string,
  modelPath: string,
  language?: string
): Promise<TranscriptResult> {
  let videoPath = getCachedVideoPath(videoUrl);
  let downloadedFresh = false;
  let audioPath = "";
  try {
    if (!videoPath) {
      videoPath = await downloadVideo(videoUrl);
      downloadedFresh = true;
      cacheVideo(videoUrl, videoPath);
    }
    audioPath = await extractAudio(videoPath);
    return await transcribe(audioPath, modelPath, { language });
  } finally {
    if (downloadedFresh && videoPath) cleanup(videoPath);
    if (audioPath) cleanup(audioPath);
  }
}


async function fetchThread(tweetId: string, apiKey: string): Promise<Tweet[]> {
  try {
    const response = await fetchTwitter(
      `${THREAD_ENDPOINT}?tweetId=${tweetId}`,
      { headers: { "x-api-key": apiKey } }
    );
    if (!response.ok) return [];
    const data = await response.json() as { tweets?: Tweet[] };
    return data.tweets ?? [];
  } catch {
    return [];
  }
}

async function fetchArticle(
  tweetId: string,
  apiKey: string
): Promise<{ title: string; content: string } | null> {
  try {
    const response = await fetchTwitter(
      `${ARTICLE_ENDPOINT}?tweet_id=${tweetId}`,
      { headers: { "x-api-key": apiKey } }
    );
    if (!response.ok) return null;
    const data = await response.json() as {
      article?: {
        title?: string;
        preview_text?: string;
        contents?: Array<{ type: string; text: string }>;
      };
    };
    const article = data.article;
    if (!article) return null;
    const content = article.contents
      ?.map((block) => block.text)
      .filter(Boolean)
      .join("\n\n") ?? article.preview_text ?? "";
    return { title: article.title ?? "", content };
  } catch {
    return null;
  }
}

function hasArticleLink(entities: TweetEntities | undefined): boolean {
  return entities?.urls?.some((u) =>
    u.expanded_url?.includes("x.com/i/article") ||
    u.expanded_url?.includes("twitter.com/i/article")
  ) ?? false;
}


export interface UserProfile {
  id: string;
  username: string;
  name: string;
  description: string;
  followers: number;
  following: number;
  tweets: number;
  listed: number;
  createdAt: string;
  verified: boolean;
  profilePicture: string;
  bannerUrl: string;
  location: string;
  website: string;
}

function userProfileFromApi(u: XquikUser, username = ""): UserProfile {
  return {
    id: u.id ?? "",
    username: u.username ?? u.userName ?? u.screen_name ?? username,
    name: u.name ?? "",
    description: u.description ?? "",
    followers: u.followers ?? u.followers_count ?? 0,
    following: u.following ?? u.friends_count ?? 0,
    tweets: u.statusesCount ?? u.statuses_count ?? 0,
    listed: u.listedCount ?? u.listed_count ?? 0,
    createdAt: u.createdAt ?? u.created_at ?? "",
    verified: u.verified ?? u.isBlueVerified ?? false,
    profilePicture: u.profilePicture ?? u.profile_image_url_https ?? "",
    bannerUrl: u.coverPicture ?? u.profile_banner_url ?? "",
    location: u.location ?? "",
    website: u.website ?? u.url ?? "",
  };
}

// Xquik returns videoVariants and durationMillis. Map them onto video_info so
// processMedia can pick a videoUrl. Without it, tweet video transcription and
// frame extraction never trigger on the Xquik backend.
function mediaFromXquik(m: XquikMedia): TweetMedia {
  const isVideo = m.type === "video" || m.type === "animated_gif";
  const media: TweetMedia = {
    type: isVideo ? "video" : "photo",
    media_url_https: m.mediaUrl ?? m.url ?? "",
  };

  if (isVideo && m.videoVariants?.length) {
    media.video_info = {
      duration_millis: m.durationMillis ?? 0,
      variants: m.videoVariants
        .filter((v): v is { bitrate?: number; contentType?: string; url: string } => Boolean(v.url))
        .map((v) => ({
          bitrate: v.bitrate,
          content_type: v.contentType ?? "video/mp4",
          url: v.url,
        })),
    };
  }

  return media;
}

/** Exported for tests. */
export function tweetFromXquik(tweet: XquikTweet, author?: XquikUser): Tweet {
  const tweetAuthor = tweet.author ?? author ?? {};
  return {
    id: tweet.id ?? "",
    url: tweet.url ?? (tweet.id ? `https://x.com/i/status/${tweet.id}` : ""),
    text: tweet.text ?? "",
    createdAt: tweet.createdAt ?? "",
    likeCount: tweet.likeCount ?? 0,
    retweetCount: tweet.retweetCount ?? 0,
    replyCount: tweet.replyCount ?? 0,
    viewCount: tweet.viewCount ?? 0,
    bookmarkCount: tweet.bookmarkCount ?? 0,
    lang: tweet.lang ?? "",
    author: {
      userName: tweetAuthor.username ?? tweetAuthor.userName ?? tweetAuthor.screen_name ?? "",
      name: tweetAuthor.name ?? "",
      profilePicture: tweetAuthor.profilePicture ?? tweetAuthor.profile_image_url_https ?? "",
      followers: tweetAuthor.followers ?? tweetAuthor.followers_count ?? 0,
    },
    extendedEntities: tweet.media?.length
      ? { media: tweet.media.map(mediaFromXquik) }
      : undefined,
    entities: tweet.entities,
    quoted_tweet: tweet.quoted_tweet ? tweetFromXquik(tweet.quoted_tweet as XquikTweet) : null,
    isQuote: tweet.isQuoteStatus ?? Boolean(tweet.quoted_tweet),
  };
}

export async function fetchUserProfile(
  username: string,
  apiKey: string
): Promise<UserProfile> {
  if (usingXquik()) {
    const data = await fetchXquikJson<XquikUser>(`/x/users/${encodeURIComponent(username)}`, apiKey);
    return userProfileFromApi(data, username);
  }

  const response = await fetchTwitter(`${USER_INFO_ENDPOINT}?userName=${encodeURIComponent(username)}`, {
    headers: { "x-api-key": apiKey },
  });

  if (!response.ok) {
    throw new Error(`Twitter API error: ${response.status} ${await response.text()}`);
  }

  const data = await response.json() as { data?: any };
  const u = data.data;
  if (!u) throw new Error(`User not found: ${username}`);

  return userProfileFromApi(u, username);
}


export async function fetchUserTweets(
  username: string,
  apiKey: string,
  cursor?: string
): Promise<{ tweets: ProcessedTweet[]; nextCursor: string | null }> {
  if (usingXquik()) {
    const data = await fetchXquikJson<{
      tweets?: XquikTweet[];
      has_next_page?: boolean;
      next_cursor?: string;
    }>(`/x/users/${encodeURIComponent(username)}/tweets`, apiKey, { cursor });
    return {
      tweets: (data.tweets ?? []).map((tweet) => processTweet(tweetFromXquik(tweet))),
      nextCursor: data.has_next_page ? (data.next_cursor ?? null) : null,
    };
  }

  let url = `${USER_TWEETS_ENDPOINT}?userName=${encodeURIComponent(username)}`;
  if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;

  const response = await fetchTwitter(url, {
    headers: { "x-api-key": apiKey },
  });

  if (!response.ok) {
    throw new Error(`Twitter API error: ${response.status} ${await response.text()}`);
  }

  const data = await response.json() as {
    tweets?: Tweet[]; data?: { tweets?: Tweet[] }; has_next_page?: boolean; next_cursor?: string; status?: string;
  };
  const rows = data.tweets ?? data.data?.tweets;
  if (data.status === "error" || !Array.isArray(rows)) throw new Error("Invalid Twitter timeline response");
  const tweets = rows.map(processTweet);
  const nextCursor = data.has_next_page ? (data.next_cursor ?? null) : null;

  return { tweets, nextCursor };
}


export async function fetchUserFollowers(
  username: string,
  apiKey: string,
  cursor?: string
): Promise<{ users: UserProfile[]; nextCursor: string | null }> {
  if (usingXquik()) {
    const data = await fetchXquikJson<{
      users?: XquikUser[];
      has_next_page?: boolean;
      next_cursor?: string;
    }>(`/x/users/${encodeURIComponent(username)}/followers`, apiKey, { cursor });
    return {
      users: (data.users ?? []).map((user) => userProfileFromApi(user)),
      nextCursor: data.has_next_page ? (data.next_cursor ?? null) : null,
    };
  }

  let url = `${USER_FOLLOWERS_ENDPOINT}?userName=${encodeURIComponent(username)}`;
  if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;

  const response = await fetchTwitter(url, {
    headers: { "x-api-key": apiKey },
  });

  if (!response.ok) {
    throw new Error(`Twitter API error: ${response.status} ${await response.text()}`);
  }

  const data = await response.json() as { followers?: any[]; has_next_page?: boolean; next_cursor?: string };
  const users: UserProfile[] = (data.followers ?? []).map((u: any) => userProfileFromApi(u));

  return { users, nextCursor: data.has_next_page ? (data.next_cursor ?? null) : null };
}

export async function fetchUserFollowing(
  username: string,
  apiKey: string,
  cursor?: string
): Promise<{ users: UserProfile[]; nextCursor: string | null }> {
  if (usingXquik()) {
    const data = await fetchXquikJson<{
      users?: XquikUser[];
      has_next_page?: boolean;
      next_cursor?: string;
    }>(`/x/users/${encodeURIComponent(username)}/following`, apiKey, { cursor });
    return {
      users: (data.users ?? []).map((user) => userProfileFromApi(user)),
      nextCursor: data.has_next_page ? (data.next_cursor ?? null) : null,
    };
  }

  let url = `${USER_FOLLOWING_ENDPOINT}?userName=${encodeURIComponent(username)}`;
  if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;

  const response = await fetchTwitter(url, {
    headers: { "x-api-key": apiKey },
  });

  if (!response.ok) {
    throw new Error(`Twitter API error: ${response.status} ${await response.text()}`);
  }

  const data = await response.json() as { followings?: any[]; has_next_page?: boolean; next_cursor?: string };
  const users: UserProfile[] = (data.followings ?? []).map((u: any) => userProfileFromApi(u));

  return { users, nextCursor: data.has_next_page ? (data.next_cursor ?? null) : null };
}


export async function fetchTweetReplies(
  tweetId: string,
  apiKey: string,
  cursor?: string
): Promise<{ tweets: ProcessedTweet[]; nextCursor: string | null }> {
  if (usingXquik()) {
    const data = await fetchXquikJson<{
      tweets?: XquikTweet[];
      has_next_page?: boolean;
      next_cursor?: string;
    }>(`/x/tweets/${encodeURIComponent(tweetId)}/replies`, apiKey, { cursor });
    return {
      tweets: (data.tweets ?? []).map((tweet) => processTweet(tweetFromXquik(tweet))),
      nextCursor: data.has_next_page ? (data.next_cursor ?? null) : null,
    };
  }

  let url = `${TWEET_REPLIES_ENDPOINT}?tweetId=${tweetId}`;
  if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;

  const response = await fetchTwitter(url, { headers: { "x-api-key": apiKey } });
  if (!response.ok) throw new Error(`Twitter API error: ${response.status} ${await response.text()}`);

  const data = await response.json() as { tweets?: Tweet[]; has_next_page?: boolean; next_cursor?: string };
  return {
    tweets: (data.tweets ?? []).map(processTweet),
    nextCursor: data.has_next_page ? (data.next_cursor ?? null) : null,
  };
}

export async function fetchTweetQuotes(
  tweetId: string,
  apiKey: string,
  cursor?: string
): Promise<{ tweets: ProcessedTweet[]; nextCursor: string | null }> {
  if (usingXquik()) {
    const data = await fetchXquikJson<{
      tweets?: XquikTweet[];
      has_next_page?: boolean;
      next_cursor?: string;
    }>(`/x/tweets/${encodeURIComponent(tweetId)}/quotes`, apiKey, { cursor });
    return {
      tweets: (data.tweets ?? []).map((tweet) => processTweet(tweetFromXquik(tweet))),
      nextCursor: data.has_next_page ? (data.next_cursor ?? null) : null,
    };
  }

  let url = `${TWEET_QUOTES_ENDPOINT}?tweetId=${tweetId}`;
  if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;

  const response = await fetchTwitter(url, { headers: { "x-api-key": apiKey } });
  if (!response.ok) throw new Error(`Twitter API error: ${response.status} ${await response.text()}`);

  const data = await response.json() as { tweets?: Tweet[]; has_next_page?: boolean; next_cursor?: string };
  return {
    tweets: (data.tweets ?? []).map(processTweet),
    nextCursor: data.has_next_page ? (data.next_cursor ?? null) : null,
  };
}

export async function fetchTweetRetweeters(
  tweetId: string,
  apiKey: string,
  cursor?: string
): Promise<{ users: UserProfile[]; nextCursor: string | null }> {
  if (usingXquik()) {
    const data = await fetchXquikJson<{
      users?: XquikUser[];
      has_next_page?: boolean;
      next_cursor?: string;
    }>(`/x/tweets/${encodeURIComponent(tweetId)}/retweeters`, apiKey, { cursor });
    return {
      users: (data.users ?? []).map((user) => userProfileFromApi(user)),
      nextCursor: data.has_next_page ? (data.next_cursor ?? null) : null,
    };
  }

  let url = `${TWEET_RETWEETERS_ENDPOINT}?tweetId=${tweetId}`;
  if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;

  const response = await fetchTwitter(url, { headers: { "x-api-key": apiKey } });
  if (!response.ok) throw new Error(`Twitter API error: ${response.status} ${await response.text()}`);

  const data = await response.json() as { users?: any[]; has_next_page?: boolean; next_cursor?: string };
  const users: UserProfile[] = (data.users ?? []).map((u: any) => userProfileFromApi(u));

  return { users, nextCursor: data.has_next_page ? (data.next_cursor ?? null) : null };
}


export async function searchTweets(
  query: string,
  apiKey: string,
  cursor?: string
): Promise<{ tweets: ProcessedTweet[]; nextCursor: string | null }> {
  if (usingXquik()) {
    const data = await fetchXquikJson<{
      tweets?: XquikTweet[];
      has_next_page?: boolean;
      next_cursor?: string;
    }>("/x/tweets/search", apiKey, { q: query, cursor });
    return {
      tweets: (data.tweets ?? []).map((tweet) => processTweet(tweetFromXquik(tweet))),
      nextCursor: data.has_next_page ? (data.next_cursor ?? null) : null,
    };
  }

  let url = `${SEARCH_ENDPOINT}?query=${encodeURIComponent(query)}`;
  if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;

  const response = await fetchTwitter(url, { headers: { "x-api-key": apiKey } });
  if (!response.ok) throw new Error(`Twitter API error: ${response.status} ${await response.text()}`);

  const data = await response.json() as { tweets?: Tweet[]; status?: string; has_next_page?: boolean; next_cursor?: string };
  if (data.status === "error" || !Array.isArray(data.tweets)) throw new Error("Invalid Twitter search response");
  return {
    tweets: (data.tweets ?? []).map(processTweet),
    nextCursor: data.has_next_page ? (data.next_cursor ?? null) : null,
  };
}


export async function fetchTrends(
  apiKey: string,
  woeid: number = 1
): Promise<Array<{ name: string; tweetVolume: number | null }>> {
  if (usingXquik()) {
    const data = await fetchXquikJson<{
      trends?: Array<{ name?: string; tweetVolume?: number; tweet_volume?: number }>;
    }>("/trends", apiKey, { woeid });
    return (data.trends ?? []).map((trend) => ({
      name: trend.name ?? "",
      tweetVolume: trend.tweetVolume ?? trend.tweet_volume ?? null,
    }));
  }

  const response = await fetchTwitter(`${TRENDS_ENDPOINT}?woeid=${woeid}`, {
    headers: { "x-api-key": apiKey },
  });
  if (!response.ok) throw new Error(`Twitter API error: ${response.status} ${await response.text()}`);

  const data = await response.json() as { trends?: Array<{ name: string; tweet_volume?: number }> };
  return (data.trends ?? []).map((t) => ({
    name: t.name,
    tweetVolume: t.tweet_volume ?? null,
  }));
}


export async function fetchUserAbout(
  username: string,
  apiKey: string
): Promise<any> {
  if (usingXquik()) return await fetchUserProfile(username, apiKey);

  const response = await fetchTwitter(`${USER_ABOUT_ENDPOINT}?userName=${encodeURIComponent(username)}`, {
    headers: { "x-api-key": apiKey },
  });
  if (!response.ok) throw new Error(`Twitter API error: ${response.status} ${await response.text()}`);
  return await response.json();
}


export async function fetchUserMentions(
  username: string,
  apiKey: string,
  cursor?: string
): Promise<{ tweets: ProcessedTweet[]; nextCursor: string | null }> {
  if (usingXquik()) {
    const data = await fetchXquikJson<{
      tweets?: XquikTweet[];
      has_next_page?: boolean;
      next_cursor?: string;
    }>(`/x/users/${encodeURIComponent(username)}/mentions`, apiKey, { cursor });
    return {
      tweets: (data.tweets ?? []).map((tweet) => processTweet(tweetFromXquik(tweet))),
      nextCursor: data.has_next_page ? (data.next_cursor ?? null) : null,
    };
  }

  let url = `${USER_MENTIONS_ENDPOINT}?userName=${encodeURIComponent(username)}`;
  if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
  const response = await fetchTwitter(url, { headers: { "x-api-key": apiKey } });
  if (!response.ok) throw new Error(`Twitter API error: ${response.status} ${await response.text()}`);
  const data = await response.json() as { tweets?: Tweet[]; has_next_page?: boolean; next_cursor?: string };
  return {
    tweets: (data.tweets ?? []).map(processTweet),
    nextCursor: data.has_next_page ? (data.next_cursor ?? null) : null,
  };
}


export async function searchUsers(
  query: string,
  apiKey: string
): Promise<UserProfile[]> {
  if (usingXquik()) {
    const data = await fetchXquikJson<{ users?: XquikUser[] }>("/x/users/search", apiKey, { q: query });
    return (data.users ?? []).map((user) => userProfileFromApi(user));
  }

  const response = await fetchTwitter(`${USER_SEARCH_ENDPOINT}?query=${encodeURIComponent(query)}`, {
    headers: { "x-api-key": apiKey },
  });
  if (!response.ok) throw new Error(`Twitter API error: ${response.status} ${await response.text()}`);
  const data = await response.json() as { users?: any[] };
  return (data.users ?? []).map((u: any) => userProfileFromApi(u));
}


export async function fetchVerifiedFollowers(
  username: string,
  apiKey: string,
  cursor?: string
): Promise<{ users: UserProfile[]; nextCursor: string | null }> {
  if (usingXquik()) {
    const data = await fetchXquikJson<{
      users?: XquikUser[];
      has_next_page?: boolean;
      next_cursor?: string;
    }>(`/x/users/${encodeURIComponent(username)}/verified-followers`, apiKey, { cursor });
    return {
      users: (data.users ?? []).map((user) => ({ ...userProfileFromApi(user), verified: true })),
      nextCursor: data.has_next_page ? (data.next_cursor ?? null) : null,
    };
  }

  let url = `${VERIFIED_FOLLOWERS_ENDPOINT}?userName=${encodeURIComponent(username)}`;
  if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
  const response = await fetchTwitter(url, { headers: { "x-api-key": apiKey } });
  if (!response.ok) throw new Error(`Twitter API error: ${response.status} ${await response.text()}`);
  const data = await response.json() as { followers?: any[]; has_next_page?: boolean; next_cursor?: string };
  const users: UserProfile[] = (data.followers ?? []).map((u: any) => ({ ...userProfileFromApi(u), verified: true }));
  return { users, nextCursor: data.has_next_page ? (data.next_cursor ?? null) : null };
}


export async function checkFollowRelationship(
  sourceUsername: string,
  targetUsername: string,
  apiKey: string
): Promise<{ sourceFollowsTarget: boolean; targetFollowsSource: boolean }> {
  if (usingXquik()) {
    const data = await fetchXquikJson<{
      isFollowing?: boolean;
      isFollowedBy?: boolean;
    }>("/x/followers/check", apiKey, { source: sourceUsername, target: targetUsername });
    return {
      sourceFollowsTarget: data.isFollowing ?? false,
      targetFollowsSource: data.isFollowedBy ?? false,
    };
  }

  const response = await fetchTwitter(
    `${CHECK_FOLLOW_ENDPOINT}?source_user_name=${encodeURIComponent(sourceUsername)}&target_user_name=${encodeURIComponent(targetUsername)}`,
    { headers: { "x-api-key": apiKey } }
  );
  if (!response.ok) throw new Error(`Twitter API error: ${response.status} ${await response.text()}`);
  const data = await response.json() as any;
  return {
    sourceFollowsTarget: data.source_follows_target ?? data.following ?? false,
    targetFollowsSource: data.target_follows_source ?? data.followed_by ?? false,
  };
}


export async function fetchTweetRepliesV2(
  tweetId: string,
  apiKey: string,
  sortBy: "Relevance" | "Latest" | "Likes" = "Relevance",
  cursor?: string
): Promise<{ tweets: ProcessedTweet[]; nextCursor: string | null }> {
  apiKey = requireTwitterApi(apiKey);
  let url = `${TWEET_REPLIES_V2_ENDPOINT}?tweetId=${tweetId}&sortBy=${sortBy}`;
  if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
  const response = await fetchTwitter(url, { headers: { "x-api-key": apiKey } });
  if (!response.ok) throw new Error(`Twitter API error: ${response.status} ${await response.text()}`);
  const data = await response.json() as { tweets?: Tweet[]; has_next_page?: boolean; next_cursor?: string };
  return {
    tweets: (data.tweets ?? []).map(processTweet),
    nextCursor: data.has_next_page ? (data.next_cursor ?? null) : null,
  };
}


export async function fetchListTimeline(
  listId: string,
  apiKey: string,
  cursor?: string
): Promise<{ tweets: ProcessedTweet[]; nextCursor: string | null }> {
  apiKey = requireTwitterApi(apiKey);
  let url = `${LIST_TIMELINE_ENDPOINT}?listId=${listId}`;
  if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
  const response = await fetchTwitter(url, { headers: { "x-api-key": apiKey } });
  if (!response.ok) throw new Error(`Twitter API error: ${response.status} ${await response.text()}`);
  const data = await response.json() as { tweets?: Tweet[]; has_next_page?: boolean; next_cursor?: string };
  return {
    tweets: (data.tweets ?? []).map(processTweet),
    nextCursor: data.has_next_page ? (data.next_cursor ?? null) : null,
  };
}


export async function fetchCommunityTweets(
  communityId: string,
  apiKey: string,
  cursor?: string
): Promise<{ tweets: ProcessedTweet[]; nextCursor: string | null }> {
  apiKey = requireTwitterApi(apiKey);
  let url = `${COMMUNITY_TWEETS_ENDPOINT}?communityId=${communityId}`;
  if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
  const response = await fetchTwitter(url, { headers: { "x-api-key": apiKey } });
  if (!response.ok) throw new Error(`Twitter API error: ${response.status} ${await response.text()}`);
  const data = await response.json() as { tweets?: Tweet[]; has_next_page?: boolean; next_cursor?: string };
  return {
    tweets: (data.tweets ?? []).map(processTweet),
    nextCursor: data.has_next_page ? (data.next_cursor ?? null) : null,
  };
}


export async function fetchSpaceDetail(
  spaceId: string,
  apiKey: string
): Promise<any> {
  apiKey = requireTwitterApi(apiKey);
  const response = await fetchTwitter(`${SPACE_DETAIL_ENDPOINT}?spaceId=${spaceId}`, {
    headers: { "x-api-key": apiKey },
  });
  if (!response.ok) throw new Error(`Twitter API error: ${response.status} ${await response.text()}`);
  return await response.json();
}


export async function fetchBookmarks(
  loginCookie: string,
  apiKey: string,
  cursor?: string
): Promise<{ tweets: ProcessedTweet[]; nextCursor: string | null }> {
  apiKey = requireTwitterApi(apiKey);
  const body: any = { login_cookie: loginCookie };
  if (cursor) body.cursor = cursor;
  const response = await fetchTwitter(BOOKMARKS_ENDPOINT, {
    method: "POST",
    headers: { "x-api-key": apiKey, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`Twitter API error: ${response.status} ${await response.text()}`);
  const data = await response.json() as { tweets?: Tweet[]; has_next_page?: boolean; next_cursor?: string };
  return {
    tweets: (data.tweets ?? []).map(processTweet),
    nextCursor: data.has_next_page ? (data.next_cursor ?? null) : null,
  };
}


export async function addUserToMonitor(
  username: string,
  apiKey: string
): Promise<any> {
  apiKey = requireTwitterApi(apiKey);
  const response = await fetchTwitter(MONITOR_ADD_ENDPOINT, {
    method: "POST",
    headers: { "x-api-key": apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({ user_name: username }),
  });
  if (!response.ok) throw new Error(`Twitter API error: ${response.status} ${await response.text()}`);
  return await response.json();
}

export async function getMonitoredUsers(apiKey: string): Promise<any> {
  apiKey = requireTwitterApi(apiKey);
  const response = await fetchTwitter(MONITOR_LIST_ENDPOINT, { headers: { "x-api-key": apiKey } });
  if (!response.ok) throw new Error(`Twitter API error: ${response.status} ${await response.text()}`);
  return await response.json();
}

export async function removeUserFromMonitor(
  username: string,
  apiKey: string
): Promise<any> {
  apiKey = requireTwitterApi(apiKey);
  const response = await fetchTwitter(MONITOR_REMOVE_ENDPOINT, {
    method: "POST",
    headers: { "x-api-key": apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({ user_name: username }),
  });
  if (!response.ok) throw new Error(`Twitter API error: ${response.status} ${await response.text()}`);
  return await response.json();
}


export async function addFilterRule(
  tag: string,
  value: string,
  apiKey: string
): Promise<any> {
  apiKey = requireTwitterApi(apiKey);
  const response = await fetchTwitter(FILTER_ADD_ENDPOINT, {
    method: "POST",
    headers: { "x-api-key": apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({ tag, value }),
  });
  if (!response.ok) throw new Error(`Twitter API error: ${response.status} ${await response.text()}`);
  return await response.json();
}

export async function getFilterRules(apiKey: string): Promise<any> {
  apiKey = requireTwitterApi(apiKey);
  const response = await fetchTwitter(FILTER_LIST_ENDPOINT, { headers: { "x-api-key": apiKey } });
  if (!response.ok) throw new Error(`Twitter API error: ${response.status} ${await response.text()}`);
  return await response.json();
}

export async function deleteFilterRule(
  ruleId: string,
  apiKey: string
): Promise<any> {
  apiKey = requireTwitterApi(apiKey);
  const response = await fetchTwitter(FILTER_DELETE_ENDPOINT, {
    method: "DELETE",
    headers: { "x-api-key": apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({ rule_id: ruleId }),
  });
  if (!response.ok) throw new Error(`Twitter API error: ${response.status} ${await response.text()}`);
  return await response.json();
}


export async function fetchTweet(
  tweetUrl: string,
  apiKey: string
): Promise<ProcessedTweet> {
  const tweetId = extractTweetId(tweetUrl);
  if (usingXquik()) {
    const data = await fetchXquikJson<{ tweet?: XquikTweet; author?: XquikUser }>(
      `/x/tweets/${encodeURIComponent(tweetId)}`,
      apiKey
    );
    if (!data.tweet) {
      throw new Error(`No tweet found for ID: ${tweetId}`);
    }
    return processTweet(tweetFromXquik(data.tweet, data.author));
  }

  const response = await fetchTwitter(`${TWEETS_ENDPOINT}?tweet_ids=${tweetId}`, {
    headers: { "x-api-key": apiKey },
  });

  if (!response.ok) {
    throw new Error(`Twitter API error: ${response.status} ${await response.text()}`);
  }

  const data = await response.json() as { tweets: Tweet[] };
  if (!data.tweets?.length) {
    throw new Error(`No tweet found for ID: ${tweetId}`);
  }

  const rawTweet = data.tweets[0];
  const processed = processTweet(rawTweet);

  if (rawTweet.isQuote && rawTweet.quoted_tweet?.id) {
    try {
      const qtResponse = await fetchTwitter(
        `${TWEETS_ENDPOINT}?tweet_ids=${rawTweet.quoted_tweet.id}`,
        { headers: { "x-api-key": apiKey } }
      );
      if (qtResponse.ok) {
        const qtData = await qtResponse.json() as { tweets: Tweet[] };
        if (qtData.tweets?.length) {
          const fullQuotedTweet = qtData.tweets[0];
          processed.quotedTweet = processTweet(fullQuotedTweet);

          if (hasArticleLink(fullQuotedTweet.entities)) {
            const qtArticle = await fetchArticle(fullQuotedTweet.id, apiKey);
            if (qtArticle) {
              processed.quotedTweet.articleTitle = qtArticle.title;
              processed.quotedTweet.articleContent = qtArticle.content;
            }
          }
        }
      }
    } catch {
    }
  }

  const threadTweets = await fetchThread(tweetId, apiKey);
  if (threadTweets.length > 1) {
    const authorThreadTweets = threadTweets.filter(
      (t) => t.author.userName === rawTweet.author.userName && t.id !== tweetId
    );
    if (authorThreadTweets.length > 0) {
      processed.threadTweets = authorThreadTweets.map(processTweet);
    }
  }

  if (hasArticleLink(rawTweet.entities)) {
    const article = await fetchArticle(tweetId, apiKey);
    if (article) {
      processed.articleTitle = article.title;
      processed.articleContent = article.content;
    }
  }

  return processed;
}
