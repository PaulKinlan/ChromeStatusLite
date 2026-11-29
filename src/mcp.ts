import type { StatusClient } from "./handler.ts";
import { BUCKET_KEYS, hasValidBuckets } from "./lib/buckets.ts";
import { sanitizeUrl } from "./lib/url.ts";
import {
  formatStableDate,
  isValidFeatureId,
  isValidWebFeatureId,
  parseMilestoneParam,
  UpstreamFetchBudgetError,
  type WebStatusFeature,
} from "./lib/utils.ts";
import { NO_STORE_CACHE_CONTROL } from "./ui-components/layout.ts";

export const MCP_PROTOCOL_VERSION = "2025-03-26";
export const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-03-26",
  "2025-06-18",
  "2024-11-05",
] as const;

export const MCP_MAX_BODY_BYTES = 16 * 1024; // 16 KiB

const CANONICAL_ORIGIN = "https://chromestatuslite.com";
const SHOWCASE_MIN_MILESTONE = 130;

export const OBSERVATORY_PILLARS = {
  ChromeStatusLite: "https://chromestatuslite.com",
  "Time to Stable": "https://timetostable.com",
  "iwanttouse.com": "https://iwanttouse.com",
  gendn: "https://gendn.dev",
  "Chrome Platform Showcase": "https://chrome-platform-showcase.com",
  "ua-tracer": "https://uatracer.com",
} as const;

const MCP_SERVER_INFO = {
  name: "web-platform-observatory",
  version: "1.0.0",
} as const;

const SERVER_INSTRUCTIONS = [
  "Read-only MCP server for ChromeStatusLite and the 6-pillar Web Platform Observatory:",
  "1. ChromeStatusLite (https://chromestatuslite.com) — Chrome Platform Status release log, feature details, origin trials, deprecations, and snapshot history.",
  "2. Time to Stable (https://timetostable.com) — Empirical cross-browser time-to-stable timelines and Baseline convergence data.",
  "3. iwanttouse.com (https://iwanttouse.com) — Cross-browser feature support, minimum browser versions, and audience coverage.",
  "4. gendn (https://gendn.dev) — Generated API reference documentation for Chrome features not yet on MDN.",
  "5. Chrome Platform Showcase (https://chrome-platform-showcase.com) — Interactive demos for new Chrome platform features.",
  "6. ua-tracer (https://uatracer.com) — User-agent capability tracing and bot/client execution verification.",
  "Use search_features or get_milestone to discover feature IDs, get_feature for full shipping milestones and browser signals, and get_observatory_links for cross-pillar deep links.",
].join(" ");

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export const MCP_TOOLS = [
  {
    name: "search_features",
    description:
      "Search ChromeStatus features by query text (and optional Chrome milestone), returning concise summaries and canonical Observatory URLs.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          minLength: 1,
          maxLength: 200,
          description:
            "Search query for ChromeStatus features (name, API, keyword, or topic).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 25,
          default: 10,
          description: "Maximum number of results to return (default 10, max 25).",
        },
        milestone: {
          type: "integer",
          minimum: 1,
          maximum: 2000,
          description:
            "Optional Chrome milestone number to scope the search to features in that release.",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "get_feature",
    description:
      "Get full details for a single web platform feature by ChromeStatus numeric ID or web-features ID, including shipping/origin-trial milestones, Gecko/WebKit/Standards signals, Baseline status, and Observatory deep links.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: ["string", "integer"],
          description:
            "ChromeStatus numeric feature ID (1-16 digits, e.g. 5160724576993280) or web-features slug (e.g. 'view-transitions').",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "get_milestone",
    description:
      "List features shipping (Enabled by default), entering Origin Trial, behind a flag, or deprecated/removed in a specific Chrome milestone.",
    inputSchema: {
      type: "object",
      properties: {
        milestone: {
          type: "integer",
          minimum: 1,
          maximum: 2000,
          description: "Chrome milestone integer (e.g. 135).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          default: 25,
          description: "Maximum number of features to return (default 25, max 50).",
        },
      },
      required: ["milestone"],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "get_observatory_links",
    description:
      "Build the canonical deep-link map across all 6 Web Platform Observatory pillars (ChromeStatusLite, Time to Stable, iwanttouse.com, gendn, Chrome Platform Showcase, ua-tracer).",
    inputSchema: {
      type: "object",
      properties: {
        webFeatureId: {
          type: "string",
          pattern: "^[a-z0-9][a-z0-9-]{0,127}$",
          description: "Web Features / Baseline slug (e.g. 'anchor-positioning').",
        },
        chromeStatusId: {
          type: ["string", "integer"],
          description: "ChromeStatus numeric feature ID (1-16 digits).",
        },
        query: {
          type: "string",
          minLength: 1,
          maxLength: 200,
          description: "Feature name or search query when an exact ID is unknown.",
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
] as const;

const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, POST, OPTIONS",
  "access-control-allow-headers": "*",
  "access-control-max-age": "86400",
};

type JsonRpcId = string | number | null;

interface ToolCallOutput {
  content: Array<{ type: "text"; text: string }>;
  structuredContent: Record<string, unknown>;
  isError?: boolean;
}

class PayloadTooLargeError extends Error {
  constructor() {
    super(`Request body exceeds ${MCP_MAX_BODY_BYTES} bytes`);
  }
}

function rejectUnknownArgs(
  args: Record<string, unknown>,
  allowed: readonly string[],
): ToolCallOutput | null {
  const unknown = Object.keys(args).filter((k) => !allowed.includes(k));
  if (unknown.length > 0) {
    return toolError(`Unexpected argument(s): ${unknown.join(", ")}.`);
  }
  return null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function jsonResponse(
  body: unknown,
  status = 200,
  cacheControl = NO_STORE_CACHE_CONTROL,
): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": cacheControl,
      ...CORS_HEADERS,
    },
  });
}

function jsonRpcResult(id: JsonRpcId, result: unknown): Response {
  return jsonResponse({ jsonrpc: "2.0", id, result }, 200);
}

function jsonRpcError(
  id: JsonRpcId,
  code: number,
  message: string,
  status = 200,
): Response {
  return jsonResponse({ jsonrpc: "2.0", id, error: { code, message } }, status);
}

function toolError(
  message: string,
  details: Record<string, unknown> = {},
): ToolCallOutput {
  return {
    content: [{ type: "text", text: `Error: ${message}` }],
    structuredContent: { error: message, ...details },
    isError: true,
  };
}

function compactText(value: unknown, maxLen = 280): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

function parseOptionalPositiveInt(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 1 ? value : null;
  }
  if (typeof value === "string" && /^\d{1,4}$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    return parsed >= 1 ? parsed : null;
  }
  return null;
}

function normalizeChromeStatusId(raw: unknown): string | null {
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 0) return null;
    const str = String(raw);
    return isValidFeatureId(str) ? str : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return isValidFeatureId(trimmed) ? trimmed : null;
  }
  return null;
}

function buildObservatoryLinksMap(opts: {
  chromeStatusId?: string | null;
  webFeatureId?: string | null;
  query?: string | null;
  milestone?: number | null;
}) {
  const chromeStatusId = opts.chromeStatusId ?? null;
  const webFeatureId = opts.webFeatureId ?? null;
  const searchTerm = opts.query?.trim() || webFeatureId || null;
  const milestone = opts.milestone ?? null;
  const encodedQuery = searchTerm ? encodeURIComponent(searchTerm) : null;
  const encodedWebFeature = webFeatureId
    ? encodeURIComponent(webFeatureId)
    : null;

  const chromeStatusLiteUrl = chromeStatusId
    ? `${CANONICAL_ORIGIN}/feature/${encodeURIComponent(chromeStatusId)}`
    : milestone
    ? `${CANONICAL_ORIGIN}/?version=${milestone}`
    : CANONICAL_ORIGIN;

  const showcaseUrl = encodedQuery
    ? `${OBSERVATORY_PILLARS["Chrome Platform Showcase"]}/features?q=${encodedQuery}`
    : milestone && milestone >= SHOWCASE_MIN_MILESTONE
    ? `${OBSERVATORY_PILLARS["Chrome Platform Showcase"]}/v${milestone}/`
    : `${OBSERVATORY_PILLARS["Chrome Platform Showcase"]}/features`;

  return {
    ChromeStatusLite: {
      home: OBSERVATORY_PILLARS.ChromeStatusLite,
      url: chromeStatusLiteUrl,
      ...(chromeStatusId
        ? {
          markdownUrl: `${chromeStatusLiteUrl}.md`,
          historyUrl: `${chromeStatusLiteUrl}/history`,
        }
        : {}),
    },
    "Time to Stable": {
      home: OBSERVATORY_PILLARS["Time to Stable"],
      url: encodedWebFeature
        ? `${OBSERVATORY_PILLARS["Time to Stable"]}/feature/${encodedWebFeature}`
        : OBSERVATORY_PILLARS["Time to Stable"],
    },
    "iwanttouse.com": {
      home: OBSERVATORY_PILLARS["iwanttouse.com"],
      url: encodedWebFeature
        ? `${OBSERVATORY_PILLARS["iwanttouse.com"]}/#${encodedWebFeature}`
        : OBSERVATORY_PILLARS["iwanttouse.com"],
    },
    gendn: {
      home: OBSERVATORY_PILLARS.gendn,
      url: encodedQuery
        ? `${OBSERVATORY_PILLARS.gendn}/features?q=${encodedQuery}`
        : `${OBSERVATORY_PILLARS.gendn}/features`,
    },
    "Chrome Platform Showcase": {
      home: OBSERVATORY_PILLARS["Chrome Platform Showcase"],
      url: showcaseUrl,
    },
    "ua-tracer": {
      home: OBSERVATORY_PILLARS["ua-tracer"],
      url: OBSERVATORY_PILLARS["ua-tracer"],
      llmsTxt: `${OBSERVATORY_PILLARS["ua-tracer"]}/llms.txt`,
    },
  };
}

function summarizeFeature(
  feature: Record<string, unknown>,
  fallbackStatusType: string | null = null,
  fallbackMilestone: number | null = null,
) {
  const id = String(feature.id);
  const name = typeof feature.name === "string" && feature.name.trim()
    ? feature.name.trim()
    : `Feature ${id}`;
  const browsers = isPlainObject(feature.browsers) ? feature.browsers : {};
  const chrome = isPlainObject(browsers.chrome) ? browsers.chrome : {};
  const statusObj = isPlainObject(chrome.status) ? chrome.status : {};
  const status = typeof statusObj.text === "string" && statusObj.text.trim()
    ? statusObj.text.trim()
    : fallbackStatusType;
  const milestone =
    parseOptionalPositiveInt(statusObj.milestone_str) ??
    parseOptionalPositiveInt(chrome.desktop) ??
    fallbackMilestone;
  const webFeatureId = isValidWebFeatureId(feature.web_feature)
    ? feature.web_feature
    : null;
  const links = buildObservatoryLinksMap({
    chromeStatusId: id,
    webFeatureId,
    query: name,
    milestone,
  });

  return {
    id,
    name,
    summary: compactText(feature.summary, 280),
    status,
    milestone,
    webFeatureId,
    url: links.ChromeStatusLite.url,
    markdownUrl: `${links.ChromeStatusLite.url}.md`,
    observatoryUrls: {
      chromestatuslite: links.ChromeStatusLite.url,
      timetostable: links["Time to Stable"].url,
      iwanttouse: links["iwanttouse.com"].url,
      gendn: links.gendn.url,
      chromePlatformShowcase: links["Chrome Platform Showcase"].url,
      uatracer: links["ua-tracer"].url,
    },
  };
}

function extractBrowserView(browser: unknown) {
  if (!isPlainObject(browser) || !isPlainObject(browser.view)) return null;
  const view = browser.view;
  const text = typeof view.text === "string" && view.text.trim()
    ? view.text.trim()
    : null;
  const url = view.url ? sanitizeUrl(String(view.url)) : null;
  const notes = typeof view.notes === "string" && view.notes.trim()
    ? view.notes.trim()
    : null;
  if (!text && !url && !notes) return null;
  return { text, url, notes };
}

function sanitizeLinkArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => sanitizeUrl(String(item)))
    .filter((url): url is string => url !== null);
}

function extractFeatureDetails(
  feature: Record<string, unknown> | null,
  webFeatureId: string | null,
  webStatus: WebStatusFeature | null,
) {
  const id = feature && feature.id !== undefined && feature.id !== null
    ? String(feature.id)
    : null;
  const name = feature && typeof feature.name === "string" && feature.name.trim()
    ? feature.name.trim()
    : webStatus?.name?.trim() || webFeatureId || `Feature ${id ?? ""}`;
  const browsers = feature && isPlainObject(feature.browsers)
    ? feature.browsers
    : {};
  const chrome = isPlainObject(browsers.chrome) ? browsers.chrome : {};
  const chromeStatus = isPlainObject(chrome.status) ? chrome.status : {};
  const standards = feature && isPlainObject(feature.standards)
    ? feature.standards
    : {};
  const maturity = isPlainObject(standards.maturity)
    ? standards.maturity
    : {};
  const resources = feature && isPlainObject(feature.resources)
    ? feature.resources
    : {};

  const primaryMilestone =
    parseOptionalPositiveInt(chromeStatus.milestone_str) ??
    parseOptionalPositiveInt(chrome.desktop);

  const originTrialStart =
    parseOptionalPositiveInt(chrome.ot_milestone_desktop_start) ??
    parseOptionalPositiveInt(feature?.ot_milestone_desktop_start) ??
    (isPlainObject(chrome.origin_trial)
      ? parseOptionalPositiveInt(chrome.origin_trial.desktop_start)
      : null);
  const originTrialEnd =
    parseOptionalPositiveInt(chrome.ot_milestone_desktop_end) ??
    parseOptionalPositiveInt(feature?.ot_milestone_desktop_end) ??
    (isPlainObject(chrome.origin_trial)
      ? parseOptionalPositiveInt(chrome.origin_trial.desktop_end)
      : null);

  const spec = feature
    ? sanitizeUrl(String(feature.spec_link || standards.spec || ""))
    : null;
  const bug = feature
    ? sanitizeUrl(String(feature.bug_url || chrome.bug || ""))
    : null;

  const docs = sanitizeLinkArray(feature?.doc_links ?? resources.docs);
  const samples = sanitizeLinkArray(feature?.sample_links ?? resources.samples);
  const explainers = sanitizeLinkArray(feature?.explainer_links);

  const links = buildObservatoryLinksMap({
    chromeStatusId: id,
    webFeatureId,
    query: name,
    milestone: primaryMilestone,
  });

  const baselineImpls: Record<string, { status: string | null; version: string | null }> =
    {};
  if (webStatus?.browser_implementations) {
    for (const browser of ["chrome", "edge", "firefox", "safari"]) {
      const impl = webStatus.browser_implementations[browser];
      if (impl) {
        baselineImpls[browser] = {
          status: impl.status ?? null,
          version: impl.version ?? null,
        };
      }
    }
  }

  return {
    id,
    webFeatureId,
    name,
    summary: feature ? compactText(feature.summary, 2000) : null,
    motivation: feature ? compactText(feature.motivation, 2000) : null,
    category: feature && typeof feature.category === "string"
      ? feature.category
      : null,
    featureType: feature && typeof feature.feature_type === "string"
      ? feature.feature_type
      : null,
    intentStage: feature && typeof feature.intent_stage === "string"
      ? feature.intent_stage
      : null,
    breakingChange: feature && typeof feature.breaking_change === "boolean"
      ? feature.breaking_change
      : null,
    flagName: feature && typeof feature.flag_name === "string"
      ? feature.flag_name
      : null,
    milestones: {
      status: typeof chromeStatus.text === "string" ? chromeStatus.text : null,
      milestone: primaryMilestone,
      desktop: parseOptionalPositiveInt(chrome.desktop),
      android: parseOptionalPositiveInt(chrome.android),
      ios: parseOptionalPositiveInt(chrome.ios),
      webview: parseOptionalPositiveInt(chrome.webview),
      originTrial: originTrialStart || originTrialEnd
        ? { desktopStart: originTrialStart, desktopEnd: originTrialEnd }
        : null,
    },
    signals: {
      gecko: extractBrowserView(browsers.ff),
      webkit: extractBrowserView(browsers.safari),
      webDevelopers: extractBrowserView(browsers.webdev),
      standards: {
        spec,
        maturity: typeof maturity.short_text === "string"
          ? maturity.short_text
          : typeof maturity.text === "string"
          ? maturity.text
          : null,
      },
      baseline: webStatus?.baseline
        ? {
          status: webStatus.baseline.status ?? null,
          lowDate: webStatus.baseline.low_date ?? null,
          highDate: webStatus.baseline.high_date ?? null,
          browsers: baselineImpls,
        }
        : null,
    },
    resources: {
      docs,
      samples,
      explainers,
      bug,
      wpt: typeof feature?.wpt === "boolean" ? feature.wpt : null,
      wptDetails: feature ? compactText(feature.wpt_descr, 500) : null,
    },
    observatoryUrls: {
      chromestatuslite: links.ChromeStatusLite.url,
      chromestatusliteMarkdown: id ? `${links.ChromeStatusLite.url}.md` : null,
      chromestatus: id ? `https://chromestatus.com/feature/${id}` : null,
      timetostable: links["Time to Stable"].url,
      iwanttouse: links["iwanttouse.com"].url,
      gendn: links.gendn.url,
      chromePlatformShowcase: links["Chrome Platform Showcase"].url,
      uatracer: links["ua-tracer"].url,
      webstatus: webFeatureId
        ? `https://webstatus.dev/features/${encodeURIComponent(webFeatureId)}`
        : `https://webstatus.dev/?q=${encodeURIComponent(name)}`,
    },
  };
}

function featureMatchesTokens(
  feature: Record<string, unknown>,
  tokens: string[],
): boolean {
  const parts: string[] = [];
  for (
    const key of [
      "name",
      "summary",
      "category",
      "feature_type",
      "web_feature",
      "flag_name",
    ]
  ) {
    const v = feature[key];
    if (typeof v === "string") parts.push(v);
  }
  if (Array.isArray(feature.search_tags)) {
    for (const tag of feature.search_tags) {
      if (typeof tag === "string") parts.push(tag);
    }
  }
  const haystack = parts.join(" ").toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

async function handleSearchFeatures(
  args: Record<string, unknown>,
  client: StatusClient,
): Promise<ToolCallOutput> {
  const extra = rejectUnknownArgs(args, ["query", "limit", "milestone"]);
  if (extra) return extra;

  if (typeof args.query !== "string") {
    return toolError("Invalid 'query': expected a non-empty string.");
  }
  const query = args.query.trim();
  if (!query || query.length > 200) {
    return toolError(
      "Invalid 'query': must be between 1 and 200 non-whitespace characters.",
    );
  }

  let limit = 10;
  if (args.limit !== undefined) {
    if (
      typeof args.limit !== "number" || !Number.isInteger(args.limit) ||
      args.limit < 1 || args.limit > 25
    ) {
      return toolError("Invalid 'limit': expected an integer between 1 and 25.");
    }
    limit = args.limit;
  }

  let milestone: number | null = null;
  if (args.milestone !== undefined) {
    if (typeof args.milestone !== "number" || !Number.isInteger(args.milestone)) {
      return toolError(
        "Invalid 'milestone': expected an integer between 1 and 2000.",
      );
    }
    const parsed = parseMilestoneParam(String(args.milestone));
    if (parsed === null) {
      return toolError(
        "Invalid 'milestone': expected an integer between 1 and 2000.",
      );
    }
    milestone = parsed;
  }

  try {
    if (milestone !== null) {
      const featuresByType = await client.getFeaturesForVersion(milestone);
      if (!hasValidBuckets(featuresByType)) {
        return toolError(
          `Unable to load valid feature buckets for Chrome ${milestone}.`,
        );
      }
      const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
      const seen = new Set<string>();
      const matched: ReturnType<typeof summarizeFeature>[] = [];
      let totalMatches = 0;

      for (const bucketKey of BUCKET_KEYS) {
        const list = featuresByType[bucketKey];
        if (!Array.isArray(list)) continue;
        for (const item of list) {
          if (!isPlainObject(item) || item.id === undefined || item.id === null) {
            continue;
          }
          const key = String(item.id);
          if (seen.has(key)) continue;
          seen.add(key);
          if (!featureMatchesTokens(item, tokens)) continue;
          totalMatches++;
          if (matched.length < limit) {
            matched.push(summarizeFeature(item, bucketKey, milestone));
          }
        }
      }

      const lines = matched.length === 0
        ? [`No features matching "${query}" found in Chrome ${milestone}.`]
        : [
          `Found ${totalMatches} feature(s) matching "${query}" in Chrome ${milestone} (showing ${matched.length}):`,
          ...matched.map((f) =>
            `- ${f.name} (ID: ${f.id}${f.status ? `, ${f.status}` : ""}) — ${f.url}`
          ),
        ];

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: {
          query,
          milestone,
          totalCount: totalMatches,
          count: matched.length,
          results: matched,
        },
      };
    }

    const data = await client.getFeaturesByQuery(query, { num: limit });
    const rawFeatures = Array.isArray(data?.features) ? data.features : [];
    const results = rawFeatures
      .filter((item: unknown): item is Record<string, unknown> =>
        isPlainObject(item) && item.id !== undefined && item.id !== null
      )
      .slice(0, limit)
      .map((item: Record<string, unknown>) => summarizeFeature(item));

    const totalCount =
      data?.total_count !== undefined && Number.isFinite(Number(data.total_count))
        ? Number(data.total_count)
        : results.length;

    const lines = results.length === 0
      ? [`No ChromeStatus features found matching "${query}".`]
      : [
        `Found ${totalCount} feature(s) matching "${query}" (showing ${results.length}):`,
        ...results.map((f: ReturnType<typeof summarizeFeature>) =>
          `- ${f.name} (ID: ${f.id}${
            f.milestone ? `, Chrome ${f.milestone}` : ""
          }${f.status ? `, ${f.status}` : ""}) — ${f.url}`
        ),
      ];

    return {
      content: [{ type: "text", text: lines.join("\n") }],
      structuredContent: {
        query,
        milestone: null,
        totalCount,
        count: results.length,
        results,
      },
    };
  } catch (err) {
    return toolError(
      `Failed to search ChromeStatus features: ${(err as Error).message}`,
    );
  }
}

async function handleGetFeature(
  args: Record<string, unknown>,
  client: StatusClient,
): Promise<ToolCallOutput> {
  const extra = rejectUnknownArgs(args, ["id"]);
  if (extra) return extra;

  const rawId = args.id;
  const numericId = normalizeChromeStatusId(rawId);

  if (numericId !== null) {
    try {
      const feature = await client.getFeature(numericId);
      if (
        !isPlainObject(feature) || feature.id === undefined ||
        feature.id === null
      ) {
        return toolError(`ChromeStatus feature ${numericId} not found.`);
      }
      const webFeatureId = isValidWebFeatureId(feature.web_feature)
        ? feature.web_feature
        : null;
      const webStatus = webFeatureId && client.getWebStatusFeature
        ? await client.getWebStatusFeature(webFeatureId).catch(() => null)
        : null;

      const details = extractFeatureDetails(feature, webFeatureId, webStatus);
      const summaryLines = [
        `${details.name} (ChromeStatus ID: ${details.id})`,
        details.milestones.status
          ? `Status: ${details.milestones.status}${
            details.milestones.milestone
              ? ` (Chrome ${details.milestones.milestone})`
              : ""
          }`
          : null,
        details.summary ? `Summary: ${details.summary}` : null,
        `URL: ${details.observatoryUrls.chromestatuslite}`,
      ].filter((line): line is string => line !== null);

      return {
        content: [{ type: "text", text: summaryLines.join("\n") }],
        structuredContent: details,
      };
    } catch (err) {
      if (err instanceof UpstreamFetchBudgetError) {
        return toolError(
          `Feature lookup budget exhausted; retry in ${
            Math.max(1, Math.ceil(err.retryAfterMs / 1000))
          }s.`,
        );
      }
      return toolError(
        `Unable to load ChromeStatus feature ${numericId}: ${
          (err as Error).message
        }`,
      );
    }
  }

  if (typeof rawId !== "string" || !isValidWebFeatureId(rawId.trim())) {
    return toolError(
      "Invalid 'id': expected a 1-16 digit ChromeStatus numeric ID or a valid web-features slug (e.g. 'view-transitions').",
    );
  }

  const webFeatureId = rawId.trim();
  try {
    const [searchResult, webStatus] = await Promise.all([
      client.getFeaturesByQuery(webFeatureId, { num: 25 }).catch(() => null),
      client.getWebStatusFeature
        ? client.getWebStatusFeature(webFeatureId).catch(() => null)
        : Promise.resolve(null),
    ]);

    const candidates = Array.isArray(searchResult?.features)
      ? searchResult.features.filter((f: unknown): f is Record<string, unknown> =>
        isPlainObject(f) && f.id !== undefined && f.id !== null
      )
      : [];
    const exactMatch = candidates.find((f: Record<string, unknown>) =>
      f.web_feature === webFeatureId
    ) ?? null;

    let fullFeature: Record<string, unknown> | null = exactMatch;
    if (exactMatch) {
      const fetched = await client.getFeature(String(exactMatch.id)).catch(
        () => null,
      );
      if (isPlainObject(fetched) && fetched.id !== undefined) {
        fullFeature = fetched;
      }
    }

    if (!fullFeature && !webStatus) {
      return toolError(
        `No feature found for web-features ID "${webFeatureId}".`,
      );
    }

    const details = extractFeatureDetails(fullFeature, webFeatureId, webStatus);
    const summaryLines = [
      `${details.name} (web-features ID: ${webFeatureId}${
        details.id ? `, ChromeStatus ID: ${details.id}` : ""
      })`,
      details.signals.baseline?.status
        ? `Baseline: ${details.signals.baseline.status}`
        : null,
      details.summary ? `Summary: ${details.summary}` : null,
      `Observatory: ${details.observatoryUrls.timetostable}`,
    ].filter((line): line is string => line !== null);

    return {
      content: [{ type: "text", text: summaryLines.join("\n") }],
      structuredContent: details,
    };
  } catch (err) {
    return toolError(
      `Failed to resolve web-features ID "${webFeatureId}": ${
        (err as Error).message
      }`,
    );
  }
}

async function handleGetMilestone(
  args: Record<string, unknown>,
  client: StatusClient,
): Promise<ToolCallOutput> {
  const extra = rejectUnknownArgs(args, ["milestone", "limit"]);
  if (extra) return extra;

  if (typeof args.milestone !== "number" || !Number.isInteger(args.milestone)) {
    return toolError(
      "Invalid 'milestone': expected an integer between 1 and 2000.",
    );
  }
  const milestone = parseMilestoneParam(String(args.milestone));
  if (milestone === null) {
    return toolError(
      "Invalid 'milestone': expected an integer between 1 and 2000.",
    );
  }

  let limit = 25;
  if (args.limit !== undefined) {
    if (
      typeof args.limit !== "number" || !Number.isInteger(args.limit) ||
      args.limit < 1 || args.limit > 50
    ) {
      return toolError("Invalid 'limit': expected an integer between 1 and 50.");
    }
    limit = args.limit;
  }

  try {
    const versions = await client.getVersions().catch(() => [] as number[]);
    if (
      Array.isArray(versions) && versions.length > 0 &&
      !versions.includes(milestone)
    ) {
      return toolError(`Chrome milestone ${milestone} not found.`);
    }

    const [featuresByType, channels] = await Promise.all([
      client.getFeaturesForVersion(milestone),
      client.getChannels(milestone, milestone).catch(() => ({})),
    ]);

    if (!hasValidBuckets(featuresByType)) {
      return toolError(
        `Unable to load valid milestone data for Chrome ${milestone}.`,
      );
    }

    const channelData = channels?.[String(milestone)] ?? channels?.[milestone] ??
      null;
    const stableDate = formatStableDate(channelData?.stable_date);

    const bucketOrder: Array<typeof BUCKET_KEYS[number]> = [
      "Enabled by default",
      "Origin trial",
      "Deprecated",
      "Removed",
      "In developer trial (Behind a flag)",
    ];

    const counts: Record<string, number> = {
      enabledByDefault: 0,
      originTrial: 0,
      behindFlag: 0,
      deprecated: 0,
      removed: 0,
      total: 0,
    };
    const countKeyMap: Record<typeof BUCKET_KEYS[number], string> = {
      "Enabled by default": "enabledByDefault",
      "Origin trial": "originTrial",
      "In developer trial (Behind a flag)": "behindFlag",
      Deprecated: "deprecated",
      Removed: "removed",
    };

    const features: ReturnType<typeof summarizeFeature>[] = [];
    for (const bucketKey of bucketOrder) {
      const list = Array.isArray(featuresByType[bucketKey])
        ? featuresByType[bucketKey].filter((item: unknown): item is Record<string, unknown> =>
          isPlainObject(item) && item.id !== undefined && item.id !== null
        )
        : [];
      counts[countKeyMap[bucketKey]] = list.length;
      counts.total += list.length;
      for (const item of list) {
        if (features.length < limit) {
          features.push(summarizeFeature(item, bucketKey, milestone));
        }
      }
    }

    const showcaseUrl = milestone >= SHOWCASE_MIN_MILESTONE
      ? `${OBSERVATORY_PILLARS["Chrome Platform Showcase"]}/v${milestone}/`
      : null;

    const lines = [
      `Chrome ${milestone}${
        stableDate ? ` (stable date: ${stableDate})` : ""
      }: ${counts.total} features (${counts.enabledByDefault} enabled by default, ${counts.originTrial} origin trial, ${counts.behindFlag} behind a flag, ${counts.deprecated} deprecated, ${counts.removed} removed).`,
      `Release page: ${CANONICAL_ORIGIN}/?version=${milestone}`,
      ...features.map((f) => `- [${f.status ?? "Feature"}] ${f.name} (${f.id})`),
    ];

    return {
      content: [{ type: "text", text: lines.join("\n") }],
      structuredContent: {
        milestone,
        stableDate,
        counts,
        returnedCount: features.length,
        truncated: counts.total > features.length,
        chromeStatusLiteUrl: `${CANONICAL_ORIGIN}/?version=${milestone}`,
        apiUrl: `${CANONICAL_ORIGIN}/api/version/${milestone}`,
        showcaseUrl,
        features,
      },
    };
  } catch (err) {
    return toolError(
      `Failed to fetch Chrome ${milestone} features: ${(err as Error).message}`,
    );
  }
}

async function handleGetObservatoryLinks(
  args: Record<string, unknown>,
  client: StatusClient,
): Promise<ToolCallOutput> {
  const extra = rejectUnknownArgs(args, [
    "webFeatureId",
    "chromeStatusId",
    "query",
  ]);
  if (extra) return extra;

  let webFeatureId: string | null = null;
  if (args.webFeatureId !== undefined) {
    if (
      typeof args.webFeatureId !== "string" ||
      !isValidWebFeatureId(args.webFeatureId.trim())
    ) {
      return toolError(
        "Invalid 'webFeatureId': expected a lowercase web-features slug (e.g. 'anchor-positioning').",
      );
    }
    webFeatureId = args.webFeatureId.trim();
  }

  let chromeStatusId: string | null = null;
  if (args.chromeStatusId !== undefined) {
    chromeStatusId = normalizeChromeStatusId(args.chromeStatusId);
    if (chromeStatusId === null) {
      return toolError(
        "Invalid 'chromeStatusId': expected a 1-16 digit numeric ChromeStatus ID.",
      );
    }
  }

  let query: string | null = null;
  if (args.query !== undefined) {
    if (typeof args.query !== "string") {
      return toolError("Invalid 'query': expected a non-empty string.");
    }
    const trimmed = args.query.trim();
    if (!trimmed || trimmed.length > 200) {
      return toolError(
        "Invalid 'query': must be between 1 and 200 non-whitespace characters.",
      );
    }
    query = trimmed;
  }

  if (!webFeatureId && !chromeStatusId && !query) {
    return toolError(
      "Provide at least one of 'webFeatureId', 'chromeStatusId', or 'query'.",
    );
  }

  let milestone: number | null = null;
  if (chromeStatusId && (!webFeatureId || !query)) {
    const feature = await client.getFeature(chromeStatusId).catch(() => null);
    if (isPlainObject(feature)) {
      if (!webFeatureId && isValidWebFeatureId(feature.web_feature)) {
        webFeatureId = feature.web_feature;
      }
      if (!query && typeof feature.name === "string" && feature.name.trim()) {
        query = feature.name.trim();
      }
      const chrome = isPlainObject(feature.browsers) &&
          isPlainObject(feature.browsers.chrome)
        ? feature.browsers.chrome
        : null;
      const status = chrome && isPlainObject(chrome.status)
        ? chrome.status
        : null;
      milestone = parseOptionalPositiveInt(status?.milestone_str) ??
        parseOptionalPositiveInt(chrome?.desktop);
    }
  } else if (webFeatureId && (!chromeStatusId || !query)) {
    const search = await client.getFeaturesByQuery(webFeatureId, { num: 5 })
      .catch(() => null);
    const list = Array.isArray(search?.features) ? search.features : [];
    const exact = list.find((item: unknown) =>
      isPlainObject(item) && item.web_feature === webFeatureId
    );
    if (isPlainObject(exact)) {
      if (!chromeStatusId && exact.id !== undefined && exact.id !== null) {
        chromeStatusId = normalizeChromeStatusId(exact.id);
      }
      if (!query && typeof exact.name === "string" && exact.name.trim()) {
        query = exact.name.trim();
      }
    }
  }

  const pillars = buildObservatoryLinksMap({
    chromeStatusId,
    webFeatureId,
    query,
    milestone,
  });

  const lines = [
    "Web Platform Observatory deep links:",
    ...Object.entries(pillars).map(([name, info]) => `- ${name}: ${info.url}`),
  ];

  return {
    content: [{ type: "text", text: lines.join("\n") }],
    structuredContent: {
      resolved: {
        chromeStatusId,
        webFeatureId,
        query,
        milestone,
      },
      pillars,
    },
  };
}

const TOOL_HANDLERS: Record<
  string,
  (args: Record<string, unknown>, client: StatusClient) => Promise<ToolCallOutput>
> = {
  search_features: handleSearchFeatures,
  get_feature: handleGetFeature,
  get_milestone: handleGetMilestone,
  get_observatory_links: handleGetObservatoryLinks,
};

async function readBoundedBody(request: Request): Promise<string> {
  const rawLength = request.headers.get("content-length");
  if (rawLength !== null && /^\d+$/.test(rawLength.trim())) {
    const declared = Number.parseInt(rawLength.trim(), 10);
    if (declared > MCP_MAX_BODY_BYTES) {
      throw new PayloadTooLargeError();
    }
  }
  if (!request.body) return "";

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MCP_MAX_BODY_BYTES) {
        const err = new PayloadTooLargeError();
        await reader.cancel(err).catch(() => {});
        throw err;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

function buildDiscoveryMetadata() {
  return {
    name: MCP_SERVER_INFO.name,
    version: MCP_SERVER_INFO.version,
    description:
      "Read-only Streamable HTTP MCP server for ChromeStatusLite and the 6-pillar Web Platform Observatory.",
    endpoint: `${CANONICAL_ORIGIN}/mcp`,
    transport: "streamable-http",
    protocolVersion: MCP_PROTOCOL_VERSION,
    supportedProtocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
    readOnly: true,
    authentication: "none",
    tools: MCP_TOOLS.map((tool) => ({
      name: tool.name,
      description: tool.description,
    })),
    pillars: OBSERVATORY_PILLARS,
    clientConfig: {
      claudeCode:
        `claude mcp add --transport http web-platform-observatory ${CANONICAL_ORIGIN}/mcp`,
      mcpServers: {
        "web-platform-observatory": {
          type: "http",
          url: `${CANONICAL_ORIGIN}/mcp`,
        },
      },
    },
  };
}

export async function handleMcpRequest(
  request: Request,
  client: StatusClient,
): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "cache-control": NO_STORE_CACHE_CONTROL,
        ...CORS_HEADERS,
      },
    });
  }

  if (request.method === "GET" || request.method === "HEAD") {
    return jsonResponse(
      buildDiscoveryMetadata(),
      200,
      "public, max-age=3600",
    );
  }

  if (request.method !== "POST") {
    return new Response(null, {
      status: 405,
      headers: {
        allow: "GET, HEAD, POST, OPTIONS",
        "cache-control": NO_STORE_CACHE_CONTROL,
        ...CORS_HEADERS,
      },
    });
  }

  const contentType = (request.headers.get("content-type") ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (contentType !== "application/json") {
    return jsonResponse(
      { error: "Unsupported Media Type: expected application/json" },
      415,
    );
  }

  let rawBody: string;
  try {
    rawBody = await readBoundedBody(request);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return jsonResponse({ error: err.message }, 413);
    }
    return jsonRpcError(null, -32700, "Parse error: unable to read body", 400);
  }

  if (!rawBody.trim()) {
    return jsonRpcError(null, -32700, "Parse error: empty JSON body", 400);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return jsonRpcError(null, -32700, "Parse error: invalid JSON", 400);
  }

  if (!isPlainObject(parsed)) {
    return jsonRpcError(null, -32600, "Invalid Request: expected JSON object", 400);
  }

  const hasId = "id" in parsed && parsed.id !== undefined;
  let id: JsonRpcId = null;
  if (hasId) {
    const rawId = parsed.id;
    const validId = typeof rawId === "string" ||
      (typeof rawId === "number" && Number.isFinite(rawId)) ||
      rawId === null;
    if (!validId) {
      return jsonRpcError(null, -32600, "Invalid Request: invalid id", 400);
    }
    id = rawId as JsonRpcId;
  }

  if (
    parsed.jsonrpc !== "2.0" ||
    typeof parsed.method !== "string" ||
    parsed.method.length === 0
  ) {
    return jsonRpcError(
      id,
      -32600,
      "Invalid Request: expected jsonrpc '2.0' and non-empty method",
      400,
    );
  }

  if (parsed.params !== undefined && !isPlainObject(parsed.params)) {
    return jsonRpcError(id, -32602, "Invalid params: expected object");
  }
  const params = isPlainObject(parsed.params) ? parsed.params : {};

  // JSON-RPC notifications omit `id` and expect 202 Accepted with an empty body.
  if (!hasId || parsed.method.startsWith("notifications/")) {
    return new Response(null, {
      status: 202,
      headers: {
        "cache-control": NO_STORE_CACHE_CONTROL,
        ...CORS_HEADERS,
      },
    });
  }

  switch (parsed.method) {
    case "initialize": {
      const requestedVersion = typeof params.protocolVersion === "string"
        ? params.protocolVersion
        : "";
      const protocolVersion =
        (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(
            requestedVersion,
          )
          ? requestedVersion
          : MCP_PROTOCOL_VERSION;
      return jsonRpcResult(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: MCP_SERVER_INFO,
        instructions: SERVER_INSTRUCTIONS,
      });
    }

    case "ping":
      return jsonRpcResult(id, {});

    case "tools/list":
      return jsonRpcResult(id, { tools: MCP_TOOLS });

    case "tools/call": {
      if (typeof params.name !== "string" || !params.name.trim()) {
        return jsonRpcError(
          id,
          -32602,
          "Invalid params: 'name' must be a non-empty string",
        );
      }
      if (
        params.arguments !== undefined && !isPlainObject(params.arguments)
      ) {
        return jsonRpcError(
          id,
          -32602,
          "Invalid params: 'arguments' must be an object",
        );
      }
      const toolName = params.name.trim();
      const handler = TOOL_HANDLERS[toolName];
      if (!handler) {
        return jsonRpcError(id, -32602, `Unknown tool: ${toolName}`);
      }
      const output = await handler(
        isPlainObject(params.arguments) ? params.arguments : {},
        client,
      );
      return jsonRpcResult(id, output);
    }

    default:
      return jsonRpcError(id, -32601, `Method not found: ${parsed.method}`);
  }
}
