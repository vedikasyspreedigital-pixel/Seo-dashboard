import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { prisma } from "../backend/db/client.js";
import { processRun } from "../backend/worker/processRun.js";
import { createSerperCall, urlKey } from "../backend/dataforseo/serperClient.js";
import { RECHECK_DELAY_MS, betterRank, isSharpDrop } from "../backend/dataforseo/dropRecheck.js";
import { buildDiagnostics } from "../backend/dataforseo/runDiagnostics.js";
import type { DataForSeoRequestPayload } from "../backend/dataforseo/client.js";

// Serper's advice after the 30 Nov 2026 run (sites 20-60 places too low): send only gl + hl, skip repeated URLs,
// and ask a sharp drop again 15s later, keeping the better answer.

const env = { SERPER_API_KEY: "test-key" } as NodeJS.ProcessEnv;
// As on live: with Serper the poisoned-page check (DataForSEO only) is off.
process.env.RANK_PROVIDER = "serper";

/** A fake Serper: 10 links a page; the client at overall position `clientAt` (null = nowhere). `repeatOnPage2` puts
 * page 1's first link again at the top of page 2. */
function fakeSerper(clientAt: () => number | null, { repeatOnPage2 = false } = {}) {
  const sent: Record<string, unknown>[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    sent.push(body);
    const at = clientAt();
    const organic = Array.from({ length: 10 }, (_, i) => {
      const pos = (body.page - 1) * 10 + i + 1;
      const link = pos === at ? "https://www.example.com/" : `https://competitor${pos}.com/`;
      return { title: `r${pos}`, link, position: i + 1 };
    });
    if (repeatOnPage2 && body.page === 2) organic.unshift({ title: "repeat", link: "https://competitor1.com/?srsltid=abc", position: 1 });
    return new Response(JSON.stringify({ organic, credits: 1 }));
  }) as typeof fetch;
  return { fetchImpl, sent };
}

test("sharp drop: missing, or 10+ places and at least double; ordinary moves aren't", () => {
  assert.equal(isSharpDrop(1, 45), true);
  assert.equal(isSharpDrop(1, 17), true);
  assert.equal(isSharpDrop(5, 16), true);
  assert.equal(isSharpDrop(8, null), true, "ranked before, missing now");
  assert.equal(isSharpDrop(7, 11), false);
  assert.equal(isSharpDrop(30, 45), false);
  assert.equal(isSharpDrop(3, 2), false);
  assert.equal(isSharpDrop(null, null), false, "not found last time either: nothing to re-check");
  assert.equal(betterRank(45, 1), "second");
  assert.equal(betterRank(null, 30), "second");
  assert.equal(betterRank(4, null), "first");
  assert.equal(betterRank(4, 4), "first");
});

test("Serper gets only q, gl, hl and page (no location, no num)", async () => {
  const { fetchImpl, sent } = fakeSerper(() => 3);
  await createSerperCall({ fetchImpl, env })({ keyword: "x", se_domain: "google.co.in", location_name: "India", language_name: "English", stop_crawl_on_match: [{ match_value: "example.com" }] } as unknown as DataForSeoRequestPayload);
  assert.deepEqual(Object.keys(sent[0]).sort(), ["gl", "hl", "page", "q"]);
  assert.equal(sent[0].gl, "in");
});

test("a URL repeated on a later page doesn't take a position (tracking params ignored)", async () => {
  const { fetchImpl } = fakeSerper(() => 14, { repeatOnPage2: true });
  const res = await createSerperCall({ fetchImpl, env })({ keyword: "x", se_domain: "google.com.au", language_name: "English", stop_crawl_on_match: [{ match_value: "example.com" }] } as unknown as DataForSeoRequestPayload);
  const items = (res.body as { tasks: { result: { items: { url: string; rank_group: number }[] }[] }[] }).tasks[0].result[0].items;
  const client = items.find((i) => i.url.includes("example.com"))!;
  assert.equal(client.rank_group, 14, "the repeat on page 2 is skipped, so the client stays at 14 (not 15)");
  assert.equal(items.filter((i) => urlKey(i.url) === "competitor1.com").length, 1);
});

async function setup(previousRank: number | null) {
  const client = await prisma.client.create({ data: { name: `Drop Recheck - ${randomUUID()}` } });
  const rowData = (runId: string) => ({
    runId,
    rowUid: randomUUID(),
    sourceRowNumber: 1,
    keyword: "the indus club",
    targetUrl: "*example.*",
    fullUrl: "https://www.example.com",
    locationName: "India",
    seDomain: "google.co.in",
    languageName: "English",
  });
  if (previousRank !== undefined) {
    const prev = await prisma.rankingRun.create({ data: { clientId: client.id, sourceFilename: "p.xlsx", sourceFilePath: "local-test/p.xlsx", totalRows: 1, status: "COMPLETED", createdAt: new Date(Date.now() - 86_400_000) } });
    await prisma.rankingRow.create({ data: { ...rowData(prev.id), status: "COMPLETED", rankValue: previousRank, rankDisplay: previousRank == null ? "Not in 100" : String(previousRank) } });
  }
  const run = await prisma.rankingRun.create({ data: { clientId: client.id, sourceFilename: "c.xlsx", sourceFilePath: "local-test/c.xlsx", totalRows: 1, status: "PROCESSING", startedAt: new Date() } });
  const row = await prisma.rankingRow.create({ data: { ...rowData(run.id), status: "PENDING", maxRetries: 3 } });
  return { client, run, row };
}

async function cleanup(clientId: string) {
  const runs = await prisma.rankingRun.findMany({ where: { clientId } });
  for (const run of runs) {
    const rows = await prisma.rankingRow.findMany({ where: { runId: run.id } });
    await prisma.rankingRow.updateMany({ where: { runId: run.id }, data: { lastAttemptId: null } });
    for (const r of rows) await prisma.rankingRowAttempt.deleteMany({ where: { rankingRowId: r.id } });
    await prisma.rankingRow.deleteMany({ where: { runId: run.id } });
  }
  await prisma.rankingRun.deleteMany({ where: { clientId } });
  await prisma.client.delete({ where: { id: clientId } });
}

/** Run processRun with Serper answers: the n-th time the keyword is asked, the client is at positions[n]. */
async function runWith(runId: string, positions: (number | null)[]) {
  let asked = 0;
  let current: number | null = null;
  const { fetchImpl } = fakeSerper(() => current);
  const serper = createSerperCall({ fetchImpl, env });
  const sleeps: number[] = [];
  await processRun(
    runId,
    async (payload: DataForSeoRequestPayload) => {
      current = positions[asked++] ?? null;
      return serper(payload);
    },
    { sleep: async (ms) => void sleeps.push(ms) },
  );
  return { asked, sleeps };
}

test("was #1, Serper says 45, asked again 15s later says 1 -> 1 is kept", async () => {
  const { client, run, row } = await setup(1);
  try {
    const { asked, sleeps } = await runWith(run.id, [45, 1]);
    assert.equal(asked, 2);
    assert.deepEqual(sleeps, [RECHECK_DELAY_MS]);
    const done = await prisma.rankingRow.findUniqueOrThrow({ where: { id: row.id } });
    assert.equal(done.status, "COMPLETED");
    assert.equal(done.rankValue, 1);
    assert.deepEqual(done.serpCheck, { status: "recheck_better", previousRank: 1, firstRank: 45, secondRank: 1, keptRank: 1, retried: true, share: null });
  } finally {
    await cleanup(client.id);
  }
});

test("was #8, missing twice -> stays 'Not in 100' but marked not seen; the diagnostics count it", async () => {
  const { client, run, row } = await setup(8);
  try {
    await runWith(run.id, [null, null]);
    const done = await prisma.rankingRow.findUniqueOrThrow({ where: { id: row.id } });
    assert.equal(done.rankDisplay, "Not in 100");
    const check = done.serpCheck as { status: string; keptRank: number | null };
    assert.equal(check.status, "recheck_same");
    assert.equal(check.keptRank, null);
    const diag = buildDiagnostics("serper", [{ ...done, fullUrl: done.fullUrl, serpCheck: done.serpCheck }], []);
    assert.deepEqual(diag.summary.dropRecheck, { asked: 1, better: 0, notSeen: 1 });
    assert.equal(diag.summary.pageCheck.checked, 0, "not counted as a poisoned-page check");
  } finally {
    await cleanup(client.id);
  }
});

test("a worse second answer doesn't replace the first", async () => {
  const { client, run, row } = await setup(2);
  try {
    await runWith(run.id, [20, 60]);
    const done = await prisma.rankingRow.findUniqueOrThrow({ where: { id: row.id } });
    assert.equal(done.rankValue, 20);
    assert.equal((done.serpCheck as { status: string }).status, "recheck_same");
  } finally {
    await cleanup(client.id);
  }
});

test("no sharp drop, or no previous run -> asked once, no wait", async () => {
  for (const [previous, now] of [[7, 11], [null, 50]] as const) {
    const { client, run, row } = await setup(previous);
    try {
      const { asked, sleeps } = await runWith(run.id, [now]);
      assert.equal(asked, 1);
      assert.deepEqual(sleeps, []);
      const done = await prisma.rankingRow.findUniqueOrThrow({ where: { id: row.id } });
      assert.equal(done.rankValue, now);
      assert.equal(done.serpCheck, null);
    } finally {
      await cleanup(client.id);
    }
  }
});

test("SERPER_DROP_RECHECK=0 turns it off", async () => {
  const { client, run } = await setup(1);
  process.env.SERPER_DROP_RECHECK = "0";
  try {
    const { asked } = await runWith(run.id, [45, 1]);
    assert.equal(asked, 1);
  } finally {
    delete process.env.SERPER_DROP_RECHECK;
    await cleanup(client.id);
  }
});
