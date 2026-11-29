import { test } from "vitest";
import { createHandler } from "../src/handler.ts";
import { MCP_MAX_BODY_BYTES, MCP_PROTOCOL_VERSION } from "../src/mcp.ts";
import { UpstreamFetchBudgetError } from "../src/lib/utils.ts";
import { equal, fixtureClient, includes, sampleFeature } from "./fixture.ts";

function mcpPost(
  handler: (req: Request) => Promise<Response>,
  body: unknown,
  headers: Record<string, string> = {},
) {
  return handler(
    new Request("https://chromestatuslite.com/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

test("GET /mcp and HEAD /mcp return discovery metadata with CORS and security headers", async () => {
  const handler = createHandler({ client: fixtureClient() });
  const res = await handler(new Request("https://chromestatuslite.com/mcp"));
  equal(res.status, 200);
  equal(res.headers.get("content-type"), "application/json; charset=utf-8");
  equal(res.headers.get("access-control-allow-origin"), "*");
  equal(res.headers.get("x-frame-options"), "DENY");
  equal(res.headers.get("x-content-type-options"), "nosniff");

  const text = await res.text();
  const data = JSON.parse(text);
  equal(data.name, "web-platform-observatory");
  equal(data.endpoint, "https://chromestatuslite.com/mcp");
  equal(data.protocolVersion, MCP_PROTOCOL_VERSION);
  equal(data.readOnly, true);
  equal(
    data.tools.map((t: { name: string }) => t.name).join(","),
    "search_features,get_feature,get_milestone,get_observatory_links",
  );
  equal(data.pillars.ChromeStatusLite, "https://chromestatuslite.com");
  equal(data.pillars["Time to Stable"], "https://timetostable.com");
  equal(data.pillars["iwanttouse.com"], "https://iwanttouse.com");
  equal(data.pillars.gendn, "https://gendn.dev");
  equal(
    data.pillars["Chrome Platform Showcase"],
    "https://chrome-platform-showcase.com",
  );
  equal(data.pillars["ua-tracer"], "https://uatracer.com");
  includes(data.clientConfig.claudeCode, "https://chromestatuslite.com/mcp");
  equal(
    data.clientConfig.mcpServers["web-platform-observatory"].url,
    "https://chromestatuslite.com/mcp",
  );

  const head = await handler(
    new Request("https://chromestatuslite.com/mcp", { method: "HEAD" }),
  );
  equal(head.status, 200);
  equal(await head.text(), "");
  equal(
    head.headers.get("content-length"),
    String(new TextEncoder().encode(text).length),
  );

  const md = await handler(new Request("https://chromestatuslite.com/mcp.md"));
  equal(md.status, 404);
});

test("OPTIONS /mcp handles CORS preflight and unsupported verbs return 405", async () => {
  const handler = createHandler({ client: fixtureClient() });

  const preflight = await handler(
    new Request("https://chromestatuslite.com/mcp", { method: "OPTIONS" }),
  );
  equal(preflight.status, 204);
  equal(preflight.headers.get("access-control-allow-origin"), "*");
  includes(preflight.headers.get("access-control-allow-methods") || "", "POST");
  equal(preflight.headers.get("cache-control"), "no-store");

  for (const method of ["PUT", "DELETE", "PATCH"]) {
    const res = await handler(
      new Request("https://chromestatuslite.com/mcp", { method }),
    );
    equal(res.status, 405, `status for ${method}`);
    equal(res.headers.get("allow"), "GET, HEAD, POST, OPTIONS");
    equal(res.headers.get("cache-control"), "no-store");
  }
});

test("POST /mcp enforces Content-Type, body byte cap (413), and JSON-RPC 2.0 validation", async () => {
  const handler = createHandler({ client: fixtureClient() });

  const badType = await handler(
    new Request("https://chromestatuslite.com/mcp", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "{}",
    }),
  );
  equal(badType.status, 415);
  equal(badType.headers.get("cache-control"), "no-store");
  equal(badType.headers.get("access-control-allow-origin"), "*");

  const oversizedBody = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "ping",
    params: { pad: "x".repeat(MCP_MAX_BODY_BYTES + 100) },
  });
  const tooLarge = await mcpPost(handler, oversizedBody);
  equal(tooLarge.status, 413);
  equal(tooLarge.headers.get("cache-control"), "no-store");

  // Also enforce streaming cap when content-length header is absent.
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(MCP_MAX_BODY_BYTES + 1));
      controller.close();
    },
  });
  const streamTooLarge = await handler(
    new Request("https://chromestatuslite.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit),
  );
  equal(streamTooLarge.status, 413);

  const parseErr = await mcpPost(handler, "{not-json");
  equal(parseErr.status, 400);
  equal((await parseErr.json() as any).error.code, -32700);

  const emptyErr = await mcpPost(handler, "   ");
  equal(emptyErr.status, 400);
  equal((await emptyErr.json() as any).error.code, -32700);

  const arrayReq = await mcpPost(handler, []);
  equal(arrayReq.status, 400);
  equal((await arrayReq.json() as any).error.code, -32600);

  const badVersion = await mcpPost(handler, {
    jsonrpc: "1.0",
    id: 1,
    method: "ping",
  });
  equal(badVersion.status, 400);
  equal((await badVersion.json() as any).error.code, -32600);

  const badParams = await mcpPost(handler, {
    jsonrpc: "2.0",
    id: 2,
    method: "ping",
    params: ["invalid"],
  });
  equal(badParams.status, 200);
  equal((await badParams.json() as any).error.code, -32602);

  const unknownMethod = await mcpPost(handler, {
    jsonrpc: "2.0",
    id: 3,
    method: "resources/list",
  });
  equal(unknownMethod.status, 200);
  equal((await unknownMethod.json() as any).error.code, -32601);
});

test("POST /mcp handles initialize, notifications/initialized, ping, and tools/list", async () => {
  const handler = createHandler({ client: fixtureClient() });

  const initRes = await mcpPost(handler, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    },
  });
  equal(initRes.status, 200);
  equal(initRes.headers.get("access-control-allow-origin"), "*");
  const initJson = await initRes.json() as any;
  equal(initJson.id, 1);
  equal(initJson.result.protocolVersion, "2025-03-26");
  equal(initJson.result.serverInfo.name, "web-platform-observatory");
  equal(initJson.result.serverInfo.version, "1.0.0");
  equal(typeof initJson.result.capabilities.tools, "object");
  for (
    const pillar of [
      "ChromeStatusLite",
      "Time to Stable",
      "iwanttouse.com",
      "gendn",
      "Chrome Platform Showcase",
      "ua-tracer",
    ]
  ) {
    includes(initJson.result.instructions, pillar);
  }

  // Negotiates supported older protocol version, falls back for unsupported.
  const olderInit = await mcpPost(handler, {
    jsonrpc: "2.0",
    id: "v-old",
    method: "initialize",
    params: { protocolVersion: "2024-11-05" },
  });
  equal((await olderInit.json() as any).result.protocolVersion, "2024-11-05");

  const fallbackInit = await mcpPost(handler, {
    jsonrpc: "2.0",
    id: "v-unknown",
    method: "initialize",
    params: { protocolVersion: "1999-01-01" },
  });
  equal(
    (await fallbackInit.json() as any).result.protocolVersion,
    MCP_PROTOCOL_VERSION,
  );

  const notifRes = await mcpPost(handler, {
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  equal(notifRes.status, 202);
  equal(await notifRes.text(), "");
  equal(notifRes.headers.get("access-control-allow-origin"), "*");

  const pingRes = await mcpPost(handler, {
    jsonrpc: "2.0",
    id: 2,
    method: "ping",
  });
  equal(pingRes.status, 200);
  equal(JSON.stringify((await pingRes.json() as any).result), "{}");

  const listRes = await mcpPost(handler, {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/list",
  });
  equal(listRes.status, 200);
  const tools = (await listRes.json() as any).result.tools;
  equal(tools.length, 4);
  for (const tool of tools) {
    equal(tool.inputSchema.type, "object");
    equal(tool.inputSchema.additionalProperties, false);
    equal(tool.annotations.readOnlyHint, true);
    equal(tool.annotations.destructiveHint, false);
    equal(tool.annotations.idempotentHint, true);
    equal(tool.annotations.openWorldHint, false);
  }
});

test("tools/call search_features searches globally and by milestone with strict validation", async () => {
  const client = fixtureClient({
    getFeaturesByQuery: async (query, options) => {
      equal(query, "view transitions");
      equal(options?.num, 5);
      return {
        total_count: 1,
        features: [
          {
            id: 5160724576993280,
            name: "View Transitions",
            summary: "Smooth visual transitions between DOM states.",
            web_feature: "view-transitions",
            browsers: {
              chrome: {
                desktop: "111",
                status: { text: "Enabled by default", milestone_str: "111" },
              },
            },
          },
        ],
      };
    },
    getFeaturesForVersion: async (version) => {
      equal(version, 135);
      return {
        "Enabled by default": [
          {
            id: 101,
            name: "CSS Anchor Positioning",
            summary: "Anchor elements cleanly.",
            web_feature: "anchor-positioning",
          },
          {
            id: 102,
            name: "WebGPU Subgroups",
            summary: "SIMD subgroup operations.",
            web_feature: "webgpu",
          },
        ],
        "Origin trial": [],
      };
    },
  });
  const handler = createHandler({ client });

  const searchRes = await mcpPost(handler, {
    jsonrpc: "2.0",
    id: 10,
    method: "tools/call",
    params: {
      name: "search_features",
      arguments: { query: "view transitions", limit: 5 },
    },
  });
  equal(searchRes.status, 200);
  const searchJson = (await searchRes.json() as any).result;
  equal(searchJson.isError, undefined);
  equal(searchJson.structuredContent.count, 1);
  equal(searchJson.structuredContent.results[0].id, "5160724576993280");
  equal(
    searchJson.structuredContent.results[0].url,
    "https://chromestatuslite.com/feature/5160724576993280",
  );
  equal(
    searchJson.structuredContent.results[0].observatoryUrls.timetostable,
    "https://timetostable.com/feature/view-transitions",
  );
  includes(searchJson.content[0].text, "View Transitions");

  // Scoped by milestone
  const milestoneSearchRes = await mcpPost(handler, {
    jsonrpc: "2.0",
    id: 11,
    method: "tools/call",
    params: {
      name: "search_features",
      arguments: { query: "anchor", milestone: 135 },
    },
  });
  const milestoneJson = (await milestoneSearchRes.json() as any).result;
  equal(milestoneJson.structuredContent.milestone, 135);
  equal(milestoneJson.structuredContent.count, 1);
  equal(milestoneJson.structuredContent.results[0].name, "CSS Anchor Positioning");

  // Validation errors return isError: true cleanly
  for (
    const badArgs of [
      {},
      { query: "   " },
      { query: "webgpu", limit: 0 },
      { query: "webgpu", limit: 26 },
      { query: "webgpu", milestone: 2001 },
      { query: "webgpu", unknownField: true },
    ]
  ) {
    const bad = await mcpPost(handler, {
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "search_features", arguments: badArgs },
    });
    const body = await bad.json() as any;
    equal(body.result.isError, true, `expected isError for ${JSON.stringify(badArgs)}`);
  }

  // Unknown tool returns JSON-RPC -32602
  const unknownTool = await mcpPost(handler, {
    jsonrpc: "2.0",
    id: 13,
    method: "tools/call",
    params: { name: "nonexistent_tool", arguments: {} },
  });
  equal((await unknownTool.json() as any).error.code, -32602);
});

test("tools/call get_feature resolves ChromeStatus IDs and web-features IDs with full signals and Observatory URLs", async () => {
  let fetchedIds: string[] = [];
  const fullFeature = {
    ...sampleFeature,
    id: 5160724576993280,
    name: "View Transitions",
    summary: "Smooth visual transitions between DOM states.",
    motivation: "Make SPA and MPA transitions declarative.",
    web_feature: "view-transitions",
    spec_link: "https://drafts.csswg.org/css-view-transitions-1/",
    wpt: true,
    browsers: {
      chrome: {
        desktop: "111",
        android: "111",
        ot_milestone_desktop_start: "104",
        ot_milestone_desktop_end: "107",
        status: { text: "Enabled by default", milestone_str: "111" },
      },
      ff: { view: { text: "Positive", url: "https://mozilla.github.io/standards-positions/#css-view-transitions" } },
      safari: { view: { text: "Supportive", notes: "Shipped in Safari 18" } },
      webdev: { view: { text: "Strongly positive" } },
    },
    doc_links: ["https://developer.chrome.com/docs/web-platform/view-transitions"],
    sample_links: ["https://example.com/demo"],
    explainer_links: ["https://github.com/WICG/view-transitions"],
  };

  const client = fixtureClient({
    getFeature: async (id) => {
      fetchedIds.push(String(id));
      if (String(id) === "5160724576993280") return fullFeature;
      throw new Error(`Upstream HTTP 404 from /api/v0/features/${id}`);
    },
    getFeaturesByQuery: async (q) => {
      if (q === "view-transitions") {
        return { total_count: 1, features: [{ id: 5160724576993280, name: "View Transitions", web_feature: "view-transitions" }] };
      }
      return { total_count: 0, features: [] };
    },
    getWebStatusFeature: async (slug) => {
      if (slug === "view-transitions") {
        return {
          feature_id: "view-transitions",
          name: "View transitions",
          baseline: { status: "newly", low_date: "2025-10-01" },
          browser_implementations: {
            chrome: { status: "available", version: "111" },
            firefox: { status: "available", version: "144" },
            safari: { status: "available", version: "18" },
          },
        };
      }
      if (slug === "webstatus-only-feature") {
        return {
          feature_id: "webstatus-only-feature",
          name: "WebStatus Only Feature",
          baseline: { status: "widely", high_date: "2024-01-01" },
        };
      }
      return null;
    },
  });

  const handler = createHandler({ client });

  // Lookup by numeric ChromeStatus ID (number)
  const byNum = await mcpPost(handler, {
    jsonrpc: "2.0",
    id: 20,
    method: "tools/call",
    params: { name: "get_feature", arguments: { id: 5160724576993280 } },
  });
  const byNumResult = (await byNum.json() as any).result;
  equal(byNumResult.isError, undefined);
  const sc = byNumResult.structuredContent;
  equal(sc.id, "5160724576993280");
  equal(sc.webFeatureId, "view-transitions");
  equal(sc.milestones.desktop, 111);
  equal(sc.milestones.originTrial.desktopStart, 104);
  equal(sc.milestones.originTrial.desktopEnd, 107);
  equal(sc.signals.gecko.text, "Positive");
  equal(sc.signals.webkit.text, "Supportive");
  equal(sc.signals.baseline.status, "newly");
  equal(
    sc.observatoryUrls.chromestatuslite,
    "https://chromestatuslite.com/feature/5160724576993280",
  );
  equal(
    sc.observatoryUrls.timetostable,
    "https://timetostable.com/feature/view-transitions",
  );
  equal(
    sc.observatoryUrls.iwanttouse,
    "https://iwanttouse.com/#view-transitions",
  );
  includes(sc.observatoryUrls.gendn, "https://gendn.dev/features?q=");
  includes(
    sc.observatoryUrls.chromePlatformShowcase,
    "https://chrome-platform-showcase.com/features?q=",
  );

  // Lookup by web-features slug
  const bySlug = await mcpPost(handler, {
    jsonrpc: "2.0",
    id: 21,
    method: "tools/call",
    params: { name: "get_feature", arguments: { id: "view-transitions" } },
  });
  const bySlugResult = (await bySlug.json() as any).result;
  equal(bySlugResult.structuredContent.id, "5160724576993280");
  equal(bySlugResult.structuredContent.webFeatureId, "view-transitions");

  // WebStatus-only web-features slug fallback
  const wsOnly = await mcpPost(handler, {
    jsonrpc: "2.0",
    id: 22,
    method: "tools/call",
    params: { name: "get_feature", arguments: { id: "webstatus-only-feature" } },
  });
  const wsResult = (await wsOnly.json() as any).result;
  equal(wsResult.isError, undefined);
  equal(wsResult.structuredContent.name, "WebStatus Only Feature");
  equal(wsResult.structuredContent.signals.baseline.status, "widely");

  // Not found returns isError: true
  const missingNum = await mcpPost(handler, {
    jsonrpc: "2.0",
    id: 23,
    method: "tools/call",
    params: { name: "get_feature", arguments: { id: "999" } },
  });
  equal((await missingNum.json() as any).result.isError, true);

  const missingSlug = await mcpPost(handler, {
    jsonrpc: "2.0",
    id: 24,
    method: "tools/call",
    params: { name: "get_feature", arguments: { id: "does-not-exist" } },
  });
  equal((await missingSlug.json() as any).result.isError, true);

  // Invalid ID must not hit upstream
  const prevCalls = fetchedIds.length;
  const invalidId = await mcpPost(handler, {
    jsonrpc: "2.0",
    id: 25,
    method: "tools/call",
    params: { name: "get_feature", arguments: { id: "../secret" } },
  });
  equal((await invalidId.json() as any).result.isError, true);
  equal(fetchedIds.length, prevCalls);

  // Budget error returns isError: true cleanly
  const budgetHandler = createHandler({
    client: fixtureClient({
      getFeature: async () => {
        throw new UpstreamFetchBudgetError(4000);
      },
    }),
  });
  const budgetRes = await mcpPost(budgetHandler, {
    jsonrpc: "2.0",
    id: 26,
    method: "tools/call",
    params: { name: "get_feature", arguments: { id: "123" } },
  });
  const budgetJson = (await budgetRes.json() as any).result;
  equal(budgetJson.isError, true);
  includes(budgetJson.content[0].text, "retry in 4s");
});

test("tools/call get_milestone lists shipping, origin trial, and deprecated features with bounds", async () => {
  const client = fixtureClient({
    getVersions: async () => [135, 134, 133],
    getChannels: async () => ({
      "135": { stable_date: "2025-04-01T00:00:00Z" },
    }),
    getFeaturesForVersion: async (v) => {
      equal(v, 135);
      return {
        "Enabled by default": [
          { id: 1, name: "Shipped One", summary: "Shipped." },
        ],
        "Origin trial": [
          { id: 2, name: "Trial One", summary: "In OT." },
        ],
        "In developer trial (Behind a flag)": [
          { id: 3, name: "Flag One", summary: "Behind flag." },
        ],
        Deprecated: [
          { id: 4, name: "Deprecated One", summary: "Deprecated." },
        ],
        Removed: [],
      };
    },
  });
  const handler = createHandler({ client });

  const res = await mcpPost(handler, {
    jsonrpc: "2.0",
    id: 30,
    method: "tools/call",
    params: {
      name: "get_milestone",
      arguments: { milestone: 135, limit: 3 },
    },
  });
  const result = (await res.json() as any).result;
  equal(result.isError, undefined);
  const sc = result.structuredContent;
  equal(sc.milestone, 135);
  equal(sc.stableDate, "2025-04-01");
  equal(sc.counts.enabledByDefault, 1);
  equal(sc.counts.originTrial, 1);
  equal(sc.counts.behindFlag, 1);
  equal(sc.counts.deprecated, 1);
  equal(sc.counts.total, 4);
  equal(sc.returnedCount, 3);
  equal(sc.truncated, true);
  equal(sc.showcaseUrl, "https://chrome-platform-showcase.com/v135/");
  equal(sc.features.length, 3);

  // Unknown milestone or bad limit returns isError: true
  for (
    const badArgs of [
      { milestone: 120 },
      { milestone: 0 },
      { milestone: 135, limit: 51 },
      { milestone: 135, extra: 1 },
    ]
  ) {
    const bad = await mcpPost(handler, {
      jsonrpc: "2.0",
      id: 31,
      method: "tools/call",
      params: { name: "get_milestone", arguments: badArgs },
    });
    equal((await bad.json() as any).result.isError, true);
  }
});

test("tools/call get_observatory_links returns all 6 Observatory pillars and validates inputs", async () => {
  const client = fixtureClient({
    getFeature: async () => ({
      id: 5160724576993280,
      name: "View Transitions",
      web_feature: "view-transitions",
      browsers: { chrome: { status: { milestone_str: "111" } } },
    }),
  });
  const handler = createHandler({ client });

  // By chromeStatusId (enriches webFeatureId + query from feature)
  const resById = await mcpPost(handler, {
    jsonrpc: "2.0",
    id: 40,
    method: "tools/call",
    params: {
      name: "get_observatory_links",
      arguments: { chromeStatusId: "5160724576993280" },
    },
  });
  const sc1 = (await resById.json() as any).result.structuredContent;
  equal(sc1.resolved.webFeatureId, "view-transitions");
  equal(
    sc1.pillars.ChromeStatusLite.url,
    "https://chromestatuslite.com/feature/5160724576993280",
  );
  equal(
    sc1.pillars["Time to Stable"].url,
    "https://timetostable.com/feature/view-transitions",
  );
  equal(
    sc1.pillars["iwanttouse.com"].url,
    "https://iwanttouse.com/#view-transitions",
  );
  equal(
    sc1.pillars.gendn.url,
    "https://gendn.dev/features?q=View%20Transitions",
  );
  equal(
    sc1.pillars["Chrome Platform Showcase"].url,
    "https://chrome-platform-showcase.com/features?q=View%20Transitions",
  );
  equal(sc1.pillars["ua-tracer"].url, "https://uatracer.com");

  // By query only
  const resByQuery = await mcpPost(handler, {
    jsonrpc: "2.0",
    id: 41,
    method: "tools/call",
    params: {
      name: "get_observatory_links",
      arguments: { query: "WebGPU" },
    },
  });
  const sc2 = (await resByQuery.json() as any).result.structuredContent;
  equal(sc2.pillars.gendn.url, "https://gendn.dev/features?q=WebGPU");
  equal(sc2.pillars["ua-tracer"].home, "https://uatracer.com");

  // Invalid inputs return isError: true
  for (
    const badArgs of [
      {},
      { webFeatureId: "INVALID SLUG" },
      { chromeStatusId: "abc" },
      { query: "   " },
      { query: "webgpu", extra: 1 },
    ]
  ) {
    const bad = await mcpPost(handler, {
      jsonrpc: "2.0",
      id: 42,
      method: "tools/call",
      params: { name: "get_observatory_links", arguments: badArgs },
    });
    equal((await bad.json() as any).result.isError, true);
  }
});

test("/llms.txt and /about document the hosted /mcp endpoint and client config", async () => {
  const handler = createHandler({ client: fixtureClient() });

  const llmsRes = await handler(
    new Request("https://chromestatuslite.com/llms.txt"),
  );
  equal(llmsRes.status, 200);
  const llmsText = await llmsRes.text();
  includes(llmsText, "https://chromestatuslite.com/mcp");
  includes(llmsText, "search_features");
  includes(llmsText, "get_observatory_links");
  includes(llmsText, "claude mcp add --transport http web-platform-observatory");
  includes(llmsText, "https://uatracer.com");

  const aboutRes = await handler(
    new Request("https://chromestatuslite.com/about"),
  );
  equal(aboutRes.status, 200);
  const aboutHtml = await aboutRes.text();
  includes(aboutHtml, 'href="/mcp"');
  includes(aboutHtml, "claude mcp add --transport http web-platform-observatory");
  includes(aboutHtml, 'href="https://uatracer.com"');
});
