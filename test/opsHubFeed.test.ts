import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import request from "supertest";
import { prisma } from "../backend/db/client.js";
import { createApp } from "../backend/api/app.js";
import { rankingFeed, type FeedRun } from "../backend/opsHub/rankingFeed.js";
import { selectPreviousBaseline } from "../backend/baselines/selectPreviousBaseline.js";

// Ops Hub's copy of the ranking history: runs and imported reports, verified ranks first, token only.

const app = createApp(async () => {
  throw new Error("no rank checks here");
}, "mock");
const TOKEN = "test-ops-hub-token";

/** Every page of the feed, one client's runs. */
async function feedOf(since: Date, clientName: string): Promise<FeedRun[]> {
  const all: FeedRun[] = [];
  for (let page: number | null = 1; page; ) {
    const out = await rankingFeed(since, page);
    all.push(...out.runs);
    page = out.nextPage;
  }
  return all.filter((r) => r.clientName === clientName);
}

test.after(async () => {
  delete process.env.OPS_HUB_FEED_TOKEN;
  await prisma.$disconnect();
});

test("off without a token, refused with a wrong one or a bad query", async () => {
  delete process.env.OPS_HUB_FEED_TOKEN;
  assert.equal((await request(app).get("/api/ops-hub/ranking-runs")).status, 404);
  process.env.OPS_HUB_FEED_TOKEN = TOKEN;
  const get = (query: string, token?: string) => {
    const r = request(app).get(`/api/ops-hub/ranking-runs${query}`);
    return token ? r.set("Authorization", `Bearer ${token}`) : r;
  };
  assert.equal((await get("")).status, 401);
  assert.equal((await get("", "wrong")).status, 401);
  assert.equal((await get("?since=yesterday-ish", TOKEN)).status, 400);
  assert.equal((await get("?page=0", TOKEN)).status, 400);
  // Nothing changed after this date: an empty last page.
  const res = await get("?since=2999-01-01T00:00:00Z", TOKEN);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { runs: [], nextPage: null });
});

test("a client's history: imported report, run with verified ranks, newer run; test clients left out", async () => {
  const started = new Date(Date.now() - 1000);
  const workspace = (await prisma.workspace.findUnique({ where: { slug: "seo" } })) ?? (await prisma.workspace.create({ data: { slug: "seo", name: "SEO" } }));
  const name = `Feed Demo ${randomUUID().slice(0, 6)}`;
  const client = await prisma.client.create({ data: { name, workspaceId: workspace.id } });
  const hidden = await prisma.client.create({ data: { name: `${name} test`, workspaceId: workspace.id, isTestData: true } });
  const baseline = (date: string, ranks: Record<string, number | null>, sourceRunId?: string) =>
    prisma.rankingBaseline.create({
      data: {
        clientId: client.id,
        sourceFilename: "old.xlsx",
        sourceType: "EXCEL",
        baselineDate: new Date(date),
        sourceRunId,
        rows: { create: Object.entries(ranks).map(([keyword, rank]) => ({ keyword, normalizedKeyword: keyword.toLowerCase(), rankValue: rank })) },
      },
    });
  const run = (clientId: string, completedAt: string, rows: [string, number | null, string?][]) =>
    prisma.rankingRun.create({
      data: {
        clientId,
        sourceFilename: "kw.xlsx",
        sourceFilePath: "x",
        totalRows: rows.length,
        status: "COMPLETED",
        completedAt: new Date(completedAt),
        rows: {
          create: rows.map(([keyword, rankValue, location], i) => ({
            rowUid: randomUUID(),
            sourceRowNumber: i + 2,
            keyword,
            fullUrl: "https://www.feed-demo.example.com/",
            targetUrl: "*feed-demo.*",
            locationName: location ?? "India",
            seDomain: "google.co.in",
            languageName: "English",
            status: "COMPLETED" as const,
            rankValue,
            rankingUrl: rankValue ? "https://feed-demo.example.com/page" : null,
          })),
        },
      },
    });
  try {
    await baseline("2026-10-01T00:00:00Z", { "Demo widgets": 40, "demo repair": null });
    // 20:00 UTC is already the next day in India.
    const first = await run(client.id, "2026-11-01T20:00:00Z", [["demo widgets", 45], ["demo repair", 12]]);
    await baseline("2026-11-02T05:00:00Z", { "demo widgets": 9, "demo repair": 12 }, first.id);
    const second = await run(client.id, "2026-12-01T06:00:00Z", [["demo widgets", 5], ["demo repair", null], ["demo widgets", 7, "Australia"]]);
    await run(hidden.id, "2026-12-01T06:00:00Z", [["demo widgets", 1]]);

    assert.equal((await feedOf(started, hidden.name)).length, 0);
    const mine = await feedOf(started, name);
    assert.deepEqual(mine.map((r) => [r.runId, r.checkedOn, r.baselineOn, r.domain, r.department]), [
      [`import:${client.id}:2026-10-01`, "2026-10-01", null, "feed-demo.example.com", "SEO"],
      [first.id, "2026-11-02", "2026-10-01", "feed-demo.example.com", "SEO"],
      [second.id, "2026-12-01", "2026-10-01", "feed-demo.example.com", "SEO"],
    ]);
    // Compared with what the client last got: the import, then the verified ranks.
    assert.deepEqual(mine.map((r) => [r.comparedOn, r.clientReportOn, r.sourceFilename]), [
      [null, "2026-10-01", null],
      ["2026-10-01", "2026-11-02", "kw.xlsx"],
      ["2026-11-02", null, "kw.xlsx"],
    ]);
    // The verified 9 replaces the checked 45, and is what the next run compares with.
    const pick = (r: FeedRun) => r.keywords.map((k) => [k.keyword, k.position, k.previousPosition, k.baselinePosition]);
    assert.deepEqual(pick(mine[1]), [["demo widgets", 9, 40, 40], ["demo repair", 12, null, null]]);
    assert.deepEqual(pick(mine[2]), [["demo widgets", 5, 9, 40], ["demo repair", null, 12, null], ["demo widgets (Australia)", 7, 9, null]]);
    // The keyword file's columns, in the file's order.
    const file = { fullUrl: "https://www.feed-demo.example.com/", targetUrl: "*feed-demo.*", locationName: "India", seDomain: "google.co.in", languageName: "English" };
    for (const [i, locationName] of ["India", "India", "Australia"].entries()) {
      const { fullUrl, targetUrl, locationName: at, seDomain, languageName } = mine[2].keywords[i];
      assert.deepEqual({ fullUrl, targetUrl, locationName: at, seDomain, languageName }, { ...file, locationName });
    }
    assert.equal(mine[0].keywords[0].targetUrl, null);
    assert.equal(mine[2].reportSentAt, null);

    // A run nobody sent to the client is never the comparison, as in Download Excel: still the verified ranks of 2 Nov.
    const third = await run(client.id, "2026-12-10T06:00:00Z", [["demo widgets", 6], ["demo repair", 11]]);
    const excelId = (await selectPreviousBaseline(third))!.id;
    assert.equal((await prisma.rankingBaseline.findUniqueOrThrow({ where: { id: excelId } })).sourceRunId, first.id);
    const page = await feedOf(started, name);
    const last = page.find((r) => r.runId === third.id)!;
    assert.equal(last.comparedOn, "2026-11-02");
    assert.deepEqual(pick(last), [["demo widgets", 6, 9, 40], ["demo repair", 11, 12, null]]);
    // "Compare against": the report's own choice wins.
    const imported = await prisma.rankingBaseline.findFirstOrThrow({ where: { clientId: client.id, sourceRunId: null } });
    const report = await prisma.rankingReport.create({ data: { runId: third.id, clientId: client.id, previousBaselineId: imported.id } });
    const pinned = (await feedOf(started, name)).find((r) => r.runId === third.id)!;
    await prisma.rankingReport.delete({ where: { id: report.id } });
    assert.equal(pinned.comparedOn, "2026-10-01");
    assert.deepEqual(pick(pinned), [["demo widgets", 6, 40, 40], ["demo repair", 11, null, null]]);
    assert.deepEqual(Object.keys(mine[2]).sort(), ["baselineOn", "checkedOn", "clientName", "clientReportOn", "comparedOn", "department", "domain", "keywords", "reportSentAt", "runId", "sourceFilename"]);
  } finally {
    const clientId = { in: [client.id, hidden.id] };
    await prisma.rankingBaselineRow.deleteMany({ where: { baseline: { clientId } } });
    await prisma.rankingBaseline.deleteMany({ where: { clientId } });
    await prisma.rankingRow.deleteMany({ where: { run: { clientId } } });
    await prisma.rankingRun.deleteMany({ where: { clientId } });
    await prisma.client.deleteMany({ where: { id: clientId } });
  }
});
