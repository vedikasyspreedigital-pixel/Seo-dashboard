import { prisma } from "../db/client.js";
import { normalizeKeyword } from "../baselines/normalizeKeyword.js";
import { SAME_KEYWORD_SET_MIN_SHARE, selectPreviousBaseline } from "../baselines/selectPreviousBaseline.js";

/**
 * The ranking history Ops Hub copies into its Rankings pages (2026-12-23), so runs started there have the earlier
 * ranks to compare with. Read only. One entry per finished run, plus one per old report the team imported
 * ("Upload Previous Ranking"). A run whose ranks the team verified by Excel gives the VERIFIED ranks.
 * Each run says what its Download Excel says (2026-12-30): the keyword file's columns in the file's order, and the
 * previous ranks of the SAME baseline (the report's pinned one, else selectPreviousBaseline), not of the run before.
 * Left out: test clients, archived clients, Domain Intelligence prospects and workspaces Ops Hub has no team for.
 * No email addresses, notes or ClickUp links are sent.
 */

const DEPARTMENTS: Record<string, "SEO" | "ADVANCED_SEO"> = { seo: "SEO", "advanced-seo": "ADVANCED_SEO" };
export const CLIENTS_PER_PAGE = 5;
const FINISHED = ["COMPLETED", "COMPLETED_WITH_ERRORS"] as const;

export interface FeedKeyword {
  keyword: string;
  position: number | null;
  previousPosition: number | null;
  /** The comparison has this keyword: with no previousPosition it was "Not in 100" then, not new. */
  previousListed: boolean;
  baselinePosition: number | null;
  rankingUrl: string | null;
  /** The keyword file's own columns. Null for an imported old report, which only has keywords and ranks. */
  fullUrl: string | null;
  targetUrl: string | null;
  locationName: string | null;
  seDomain: string | null;
  languageName: string | null;
}

export interface FeedRun {
  runId: string;
  domain: string;
  clientName: string;
  department: "SEO" | "ADVANCED_SEO";
  checkedOn: string;
  baselineOn: string | null;
  /** The day of the ranks that previousPosition comes from. Null: nothing to compare with. */
  comparedOn: string | null;
  /** The day these ranks became the client's baseline (verified report sent, or imported). Null: later runs never compare with it. */
  clientReportOn: string | null;
  /** The uploaded keyword file's name, which Download Excel uses too. */
  sourceFilename: string | null;
  reportSentAt: string | null;
  keywords: FeedKeyword[];
}

interface Point {
  id: string;
  at: Date;
  day: string;
  sentAt: Date | null;
  changedAt: Date;
  clientReportOn: string | null;
  sourceFilename: string | null;
  /** The baseline a run's Excel and report compare with. Undefined for an imported report. */
  previous?: Previous | null;
  /** By normalized keyword. */
  ranks: Map<string, Rank>;
}

interface Rank {
  keyword: string;
  position: number | null;
  url: string | null;
  /** The keyword as in the file, normalized, without the location a second copy gets in its name. */
  plainKey: string;
  file: Pick<FeedKeyword, "fullUrl" | "targetUrl" | "locationName" | "seDomain" | "languageName">;
}

interface Previous {
  day: string;
  ranks: Map<string, { position: number | null; listed: boolean }>;
}

const NO_FILE: Rank["file"] = { fullUrl: null, targetUrl: null, locationName: null, seDomain: null, languageName: null };

/** A baseline's ranks as Download Excel reads them (exportRunExcel.ts): the first row of a keyword counts. */
async function loadPrevious(baselineId: string): Promise<Previous> {
  const b = await prisma.rankingBaseline.findUniqueOrThrow({
    where: { id: baselineId },
    select: { baselineDate: true, rows: { select: { normalizedKeyword: true, rankValue: true, rankDisplay: true } } },
  });
  const ranks: Previous["ranks"] = new Map();
  for (const r of b.rows) if (!ranks.has(r.normalizedKeyword)) ranks.set(r.normalizedKeyword, { position: r.rankValue, listed: r.rankValue !== null || r.rankDisplay !== null });
  return { day: utcDay(b.baselineDate), ranks };
}

const utcDay = (d: Date) => d.toISOString().slice(0, 10);
/** A run's calendar day in India, where the team works. */
const indiaDay = (d: Date) => utcDay(new Date(d.getTime() + 5.5 * 3_600_000));
const latest = (...dates: (Date | null | undefined)[]) => new Date(Math.max(...dates.map((d) => d?.getTime() ?? 0)));

function hostOf(raw: string | null | undefined): string {
  const host = (raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, "")
    .replace(/^www\./, "")
    .split(/[/?#:]/)[0];
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) ? host : "";
}

/** The site most of the client's rows are checked for (used when the client has no domain saved). */
function commonHost(rows: { fullUrl: string | null }[]): string {
  const counts = new Map<string, number>();
  for (const r of rows) {
    const h = hostOf(r.fullUrl);
    if (h) counts.set(h, (counts.get(h) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
}

function sameList(point: Point, other: Point): boolean {
  let shared = 0;
  for (const k of point.ranks.keys()) if (other.ranks.has(k)) shared++;
  return shared / point.ranks.size >= SAME_KEYWORD_SET_MIN_SHARE;
}

async function clientRuns(clientId: string, since: Date | null): Promise<FeedRun[]> {
  const client = await prisma.client.findUniqueOrThrow({
    where: { id: clientId },
    select: {
      name: true,
      domain: true,
      workspace: { select: { slug: true } },
      runs: {
        where: { status: { in: [...FINISHED] } },
        select: {
          id: true,
          sourceFilename: true,
          completedAt: true,
          createdAt: true,
          updatedAt: true,
          rows: { where: { status: "COMPLETED" }, orderBy: { sourceRowNumber: "asc" }, select: { keyword: true, fullUrl: true, targetUrl: true, locationName: true, seDomain: true, languageName: true, rankValue: true, rankingUrl: true } },
          reportsAsCurrentRun: { orderBy: { createdAt: "desc" }, select: { sentAt: true, updatedAt: true, previousBaselineId: true } },
          producedBaselines: { orderBy: { createdAt: "desc" }, take: 1, select: { baselineDate: true, createdAt: true, rows: { select: { keyword: true, normalizedKeyword: true, rankValue: true } } } },
        },
      },
      baselines: {
        where: { sourceRunId: null },
        orderBy: { createdAt: "asc" },
        select: { id: true, baselineDate: true, createdAt: true, rows: { select: { keyword: true, normalizedKeyword: true, rankValue: true } } },
      },
    },
  });

  const points: Point[] = [];
  const loaded = new Map<string, Previous>();
  for (const run of client.runs) {
    const at = run.completedAt ?? run.createdAt;
    const verified = run.producedBaselines[0];
    const ranks: Point["ranks"] = new Map();
    for (const r of run.rows) {
      // The same keyword for a second location keeps the location in its name.
      let name = r.keyword.trim();
      if (ranks.has(normalizeKeyword(name))) name = `${name} (${r.locationName})`;
      if (name && !ranks.has(normalizeKeyword(name))) ranks.set(normalizeKeyword(name), {
        keyword: name,
        position: r.rankValue,
        url: r.rankingUrl,
        plainKey: normalizeKeyword(r.keyword),
        file: { fullUrl: r.fullUrl, targetUrl: r.targetUrl, locationName: r.locationName, seDomain: r.seDomain, languageName: r.languageName },
      });
    }
    // The first row of a keyword counts: a second one is the same keyword for another location, which has its own name above.
    const verifiedSeen = new Set<string>();
    for (const v of verified?.rows ?? []) {
      if (verifiedSeen.has(v.normalizedKeyword)) continue;
      verifiedSeen.add(v.normalizedKeyword);
      const own = ranks.get(v.normalizedKeyword);
      ranks.set(v.normalizedKeyword, { keyword: v.keyword.trim(), position: v.rankValue, url: v.rankValue === null ? null : (own?.url ?? null), plainKey: v.normalizedKeyword, file: own?.file ?? NO_FILE });
    }
    if (!ranks.size) continue;
    const reports = run.reportsAsCurrentRun;
    const sent = reports.map((r) => r.sentAt).filter((d): d is Date => !!d);
    const changedAt = latest(run.updatedAt, verified?.createdAt, ...reports.map((r) => r.updatedAt));
    let previous: Previous | null = null;
    if (!since || changedAt >= since) {
      const baselineId = reports[0]?.previousBaselineId ?? (await selectPreviousBaseline({ id: run.id, clientId, completedAt: run.completedAt, createdAt: run.createdAt }))?.id;
      if (baselineId) {
        previous = loaded.get(baselineId) ?? (await loadPrevious(baselineId));
        loaded.set(baselineId, previous);
      }
    }
    points.push({
      id: run.id,
      at,
      day: indiaDay(at),
      sentAt: sent.length ? latest(...sent) : null,
      changedAt,
      clientReportOn: verified ? utcDay(verified.baselineDate) : null,
      sourceFilename: run.sourceFilename.slice(0, 200),
      previous,
      ranks,
    });
  }
  // Imported old reports: one per date, the newest upload of that date wins. They went to the client before.
  const imports = new Map<string, Point>();
  for (const b of client.baselines) {
    const ranks: Point["ranks"] = new Map(b.rows.filter((r) => r.keyword.trim()).map((r) => [r.normalizedKeyword, { keyword: r.keyword.trim(), position: r.rankValue, url: null, plainKey: r.normalizedKeyword, file: NO_FILE }]));
    const day = utcDay(b.baselineDate);
    if (ranks.size) imports.set(day, { id: `import:${clientId}:${day}`, at: b.baselineDate, day, sentAt: b.baselineDate, changedAt: b.createdAt, clientReportOn: day, sourceFilename: null, ranks });
  }
  points.push(...imports.values());
  points.sort((a, b) => a.at.getTime() - b.at.getTime());

  const domain = hostOf(client.domain) || commonHost(client.runs.flatMap((r) => r.rows));
  return points.flatMap((p, i) => {
    if (since && p.changedAt < since) return [];
    const earlier = points.slice(0, i);
    const matching = earlier.filter((e) => sameList(p, e));
    const baseline = matching[0];
    let previous = p.previous ?? null;
    if (p.previous === undefined) {
      // An imported report: the client's baseline before it, picked the same way.
      const before = matching.filter((e) => e.clientReportOn).at(-1) ?? earlier.filter((e) => e.clientReportOn).at(-1);
      if (before) previous = { day: before.clientReportOn!, ranks: new Map([...before.ranks].map(([k, r]) => [k, { position: r.position, listed: true }])) };
    }
    return [
      {
        runId: p.id,
        domain,
        clientName: client.name.trim().slice(0, 200),
        department: DEPARTMENTS[client.workspace!.slug],
        checkedOn: p.day,
        baselineOn: baseline?.day ?? null,
        comparedOn: previous?.day ?? null,
        clientReportOn: p.clientReportOn,
        sourceFilename: p.sourceFilename,
        reportSentAt: p.sentAt?.toISOString() ?? null,
        keywords: [...p.ranks].slice(0, 5000).map(([key, r]) => ({
          keyword: r.keyword.slice(0, 300),
          position: r.position,
          previousPosition: previous?.ranks.get(r.plainKey)?.position ?? null,
          previousListed: previous?.ranks.get(r.plainKey)?.listed ?? false,
          baselinePosition: baseline?.ranks.get(key)?.position ?? null,
          rankingUrl: r.url?.slice(0, 2000) ?? null,
          ...r.file,
        })),
      },
    ];
  });
}

/** Page `page` (from 1) of the feed: the runs of the next few clients. `nextPage` is null on the last one. */
export async function rankingFeed(since: Date | null, page: number): Promise<{ runs: FeedRun[]; nextPage: number | null }> {
  const changed = since
    ? {
        OR: [
          { runs: { some: { updatedAt: { gte: since } } } },
          { reports: { some: { updatedAt: { gte: since } } } },
          { baselines: { some: { createdAt: { gte: since } } } },
        ],
      }
    : {};
  const clients = await prisma.client.findMany({
    where: { isTestData: false, archivedAt: null, kind: "ranking", workspace: { slug: { in: Object.keys(DEPARTMENTS) } }, ...changed },
    orderBy: { id: "asc" },
    skip: (page - 1) * CLIENTS_PER_PAGE,
    take: CLIENTS_PER_PAGE + 1,
    select: { id: true },
  });
  const runs: FeedRun[] = [];
  for (const c of clients.slice(0, CLIENTS_PER_PAGE)) runs.push(...(await clientRuns(c.id, since)));
  return { runs, nextPage: clients.length > CLIENTS_PER_PAGE ? page + 1 : null };
}
