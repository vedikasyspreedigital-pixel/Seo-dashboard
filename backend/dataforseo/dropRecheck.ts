import { prisma } from "../db/client.js";

/**
 * Sharp-drop re-check for Serper (2026-11-30). On 30 Nov many sites came back 20-60 places lower than the team's
 * hand checks (e.g. "the indus club": 45, really #1). Serper confirmed an incident on automated searches and advised:
 * "If a site drops sharply compared with the previous month, re-check that keyword at least 15 seconds later and keep
 * the better result", and to treat a missing result as "not observed" rather than a confirmed drop.
 *
 * So, per keyword: compare the rank with the same keyword in the client's previous run. A sharp drop is asked once
 * more after RECHECK_DELAY_MS and the better of the two answers is kept. A keyword still missing after that keeps
 * "Not in 100", but is marked "not seen" on the run page so the team checks it by hand.
 * SERPER_DROP_RECHECK=0 turns it off.
 */

export const RECHECK_DELAY_MS = 15_000;

export type DropRecheckStatus = "recheck_better" | "recheck_same" | "recheck_failed";

export interface DropRecheck {
  status: DropRecheckStatus;
  /** The previous run's rank (null = it wasn't found then either -- never re-checked, so always a number here). */
  previousRank: number;
  /** The two readings: null = not found (secondRank is also null when the second ask failed: recheck_failed). */
  firstRank: number | null;
  secondRank: number | null;
  /** The rank kept (the better one). */
  keptRank: number | null;
  retried: true;
  share: null;
}

export function dropRecheckEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SERPER_DROP_RECHECK !== "0";
}

/**
 * A drop worth asking again: it ranked last time and now it's missing, or it fell 10+ places AND to at least twice
 * its old position (1 -> 17 and 5 -> 16 yes; 7 -> 11 and 30 -> 45 no -- ordinary movement).
 */
export function isSharpDrop(previous: number | null, now: number | null): boolean {
  if (previous == null) return false;
  if (now == null) return true;
  return now - previous >= 10 && now >= previous * 2;
}

/** Lower is better; not found is worst. */
export function betterRank(a: number | null, b: number | null): "first" | "second" {
  if (b == null) return "first";
  if (a == null) return "second";
  return b < a ? "second" : "first";
}

/**
 * The same keyword's rank in the client's previous run (same Google domain and location), from the newest earlier
 * run where that keyword finished. Null when there's no earlier reading or it wasn't found then.
 */
export async function previousRankOf(row: { runId: string; keyword: string; seDomain: string; locationName: string }): Promise<number | null> {
  const run = await prisma.rankingRun.findUnique({ where: { id: row.runId }, select: { clientId: true, createdAt: true } });
  if (!run) return null;
  const prev = await prisma.rankingRow.findFirst({
    where: {
      keyword: { equals: row.keyword.trim(), mode: "insensitive" },
      seDomain: row.seDomain,
      locationName: row.locationName,
      status: "COMPLETED",
      run: { clientId: run.clientId, id: { not: row.runId }, createdAt: { lt: run.createdAt } },
    },
    orderBy: { run: { createdAt: "desc" } },
    select: { rankValue: true },
  });
  return prev?.rankValue ?? null;
}
