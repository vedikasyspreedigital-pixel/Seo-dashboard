import { prisma } from '../db/client.js';
import { buildLiveRequest, liveSendsTarget } from '../dataforseo/buildRequest.js';
import { applyTargetFilter } from '../dataforseo/targetMatch.js';
import { recordAttemptAndApply } from '../dataforseo/recordAttemptAndApply.js';
import { dequeueRow } from '../statemachine/rowTransitions.js';
import { InvalidRowTransitionError } from '../statemachine/errors.js';
import { recomputeRunCompletion } from '../statemachine/runTransitions.js';
import { notifyRunCompletion } from '../notifications/createNotification.js';
import type { DataForSeoCallResult, DataForSeoRequestPayload } from '../dataforseo/client.js';
import { mapDataForSeoResponse } from '../dataforseo/mapResponse.js';
import { RECHECK_DELAY_MS, betterRank, dropRecheckEnabled, isSharpDrop, previousRankOf, type DropRecheck } from '../dataforseo/dropRecheck.js';
import { checkSerp, hasResults, poisonCheckEnabled, previousTopSites, type SerpCheck } from '../dataforseo/serpCheck.js';

export type CallDataForSeoFn = (payload: DataForSeoRequestPayload) => Promise<DataForSeoCallResult>;

interface RankingRowRecord {
  id: string;
  runId: string;
  keyword: string;
  targetUrl: string;
  fullUrl: string | null;
  locationName: string;
  seDomain: string;
  languageName: string;
}

// Exponential backoff between retry attempts on the SAME row. Delay is
// based on the row's own retryCount right after a failed attempt (1 = just
// failed for the first time), so the wait before attempt 2 is
// BACKOFF_BASE_MS, before attempt 3 is BACKOFF_BASE_MS*2, etc., capped at
// BACKOFF_MAX_MS.
//
// Was 500ms/1s, which put all 3 attempts within ~30s of each other --
// found via real production data (Reliance Force Security run, 2026-09-23):
// two rows got 40102 on shallow crawls (2-3 and 7-8 of ~10 pages) on every
// attempt and ended FAILED, while the identical requests re-run ~1h later
// crawled fully and one found rank 18. DataForSEO's shallow-crawl episodes
// outlast a sub-second retry, so attempts are now spread over ~45s. Only
// rows that actually fail pay this cost; a first-attempt success never
// sleeps.
const BACKOFF_BASE_MS = 15_000;
const BACKOFF_MAX_MS = 60_000;

export function backoffDelayMs(retryCount: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** (retryCount - 1), BACKOFF_MAX_MS);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface ProcessRunOptions {
  /** Injectable so tests can record retry delays without actually waiting them out. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Processes every PENDING/ERROR_RETRY row of a run sequentially: dequeue ->
 * call DataForSEO (real or injected mock) -> record+apply the response. If
 * a row comes back ERROR_RETRY (a retryable failure with retries still
 * remaining -- see mapResponse.js's isRetryableDataForSeoStatusCode and
 * rowTransitions.js's failRowAttempt), it is retried again in place, after
 * a backoff (see backoffDelayMs), until it reaches a terminal status (COMPLETED or
 * FAILED) -- never left behind in ERROR_RETRY for a human to notice and
 * manually re-trigger via a whole separate run.
 *
 * maxRetries/retryCount semantics are unchanged and unmoved from
 * rowTransitions.js: a row gets up to `maxRetries` TOTAL attempts
 * (confirmed from failRowAttempt's own guard, `retry_count + 1 >=
 * max_retries`), not maxRetries retries on top of an initial attempt.
 *
 * Still deliberately sequential (one row at a time, no concurrency) and
 * still exactly one processRun call per run started -- no new scheduler,
 * cron, or background architecture; the retry loop lives entirely inside
 * this existing function, and recomputeRunCompletion (called once at the
 * end, same as before) already returns null/no-ops if any row is still
 * non-terminal -- since every row above now only exits its inner loop once
 * terminal, that condition is never actually hit here anymore.
 *
 * Every attempt (initial or retry) still creates its own RankingRowAttempt
 * via recordAttemptAndApply, unchanged -- full attempt history is
 * preserved exactly as before, just with more rows in it per row.
 *
 * Reuses the same tested ranking/mapping/state-machine modules --
 * no logic is duplicated or changed here.
 */
export async function processRun(
  runId: string,
  callDataForSeo: CallDataForSeoFn,
  { sleep: sleepFn = sleep }: ProcessRunOptions = {},
): Promise<void> {
  const rows: RankingRowRecord[] = await prisma.rankingRow.findMany({
    where: { runId, status: { in: ['PENDING', 'ERROR_RETRY'] } },
  });

  for (const row of rows) {
    // Loop until this row reaches a terminal status. Each iteration is the
    // same dequeue/call/record sequence as before -- dequeueRow accepts
    // either PENDING or ERROR_RETRY, so re-entering it after a retryable
    // failure (the row is now ERROR_RETRY) works unchanged.
    for (;;) {
      // A cancelled run stops here -- before the next (billed) DataForSEO call, including retries.
      const run = await prisma.rankingRun.findUnique({ where: { id: runId }, select: { status: true } });
      if (run?.status !== 'PROCESSING') return;
      try {
        await dequeueRow(row.id);
      } catch (err) {
        if (err instanceof InvalidRowTransitionError) break; // another worker already has this row
        throw err;
      }
      // The whole top 100, matched to the client here (buildLiveRequest's comment).
      const requestPayload = buildLiveRequest(row);
      let { httpStatus, body, transportError } = await callDataForSeo(requestPayload);

      // "Poisoned SERP" check (serpCheck.ts): a page that doesn't look like this keyword's usual page is asked
      // for once more. Only answers with results are checked; errors take the normal retry path below.
      let serpCheck: SerpCheck | null = null;
      if (!transportError && hasResults(body) && poisonCheckEnabled()) {
        const previous = await previousTopSites(row);
        const decided = await checkSerp({ body, result: { httpStatus, body } }, previous?.sites ?? null, async () => {
          const again = await callDataForSeo(requestPayload);
          return again.transportError ? null : { body: again.body, result: { httpStatus: again.httpStatus, body: again.body } };
        });
        ({ httpStatus, body } = decided.use.result);
        serpCheck = { ...decided.check, previousRunId: previous?.runId ?? null };
      }

      // Sharp-drop re-check (dropRecheck.ts, Serper's advice after 30 Nov): a keyword that fell hard since the previous
      // run is asked again 15s later and the better answer is kept.
      let dropCheck: DropRecheck | null = null;
      if (!transportError && (body as { provider?: string } | undefined)?.provider === 'serper' && dropRecheckEnabled()) {
        const rankFrom = (b: unknown) => {
          const m = mapDataForSeoResponse({ httpStatus: 200, body: liveSendsTarget() ? b : applyTargetFilter(b, row.targetUrl), requestPayload });
          return m.outcome === 'SUCCESS' ? { rank: (m.rankValue as number | null) ?? null } : null;
        };
        const first = rankFrom(body);
        const previous = first ? await previousRankOf(row) : null;
        if (first && previous != null && isSharpDrop(previous, first.rank)) {
          await sleepFn(RECHECK_DELAY_MS);
          const again = await callDataForSeo(requestPayload);
          const second = again.transportError ? null : rankFrom(again.body);
          const base = { previousRank: previous, firstRank: first.rank, retried: true as const, share: null };
          if (!second) {
            dropCheck = { status: 'recheck_failed', ...base, secondRank: null, keptRank: first.rank };
          } else if (betterRank(first.rank, second.rank) === 'second') {
            ({ httpStatus, body } = { httpStatus: again.httpStatus, body: again.body });
            dropCheck = { status: 'recheck_better', ...base, secondRank: second.rank, keptRank: second.rank };
          } else {
            dropCheck = { status: 'recheck_same', ...base, secondRank: second.rank, keptRank: first.rank };
          }
        }
      }

      const { row: updatedRow } = await recordAttemptAndApply(row.id, {
        requestPayload,
        httpStatus,
        responseBody: body,
        transportError,
        mappingBody: body && !transportError && !liveSendsTarget() ? applyTargetFilter(body, row.targetUrl) : undefined,
      });

      const check = dropCheck ?? serpCheck;
      if (check) await prisma.rankingRow.update({ where: { id: row.id }, data: { serpCheck: check as object } });
      if (updatedRow.status !== 'ERROR_RETRY') break; // COMPLETED or FAILED -- this row is done
      await sleepFn(backoffDelayMs(updatedRow.retryCount));
    }
  }

  const completedRun = await recomputeRunCompletion(runId);
  if (completedRun) await notifyRunCompletion(completedRun);
}
