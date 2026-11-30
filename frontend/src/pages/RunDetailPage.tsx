import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { AppShell } from '../components/layout/AppShell';
import { PageHeader } from '../components/layout/PageHeader';
import { Card } from '../components/ui/Card';
import { Button } from '../components/ui/Button';
import { IconButton } from '../components/ui/IconButton';
import { Spinner } from '../components/ui/Spinner';
import { StatTile } from '../components/ui/StatTile';
import { InlineError } from '../components/ui/InlineError';
import { FilterPills } from '../components/ui/FilterPills';
import { StatusBadge } from '../components/run/StatusBadge';
import { ProcessingSummary } from '../components/run/ProcessingSummary';
import { CompletedSummary } from '../components/run/CompletedSummary';
import { RunDebugPanel } from '../components/run/RunDebugPanel';
import { RefreshIcon } from '../components/ui/icons';
import { VerifiedExcelUploadModal } from '../components/report/VerifiedExcelUploadModal';
import { describeReportGeneration, type ReportGenerationNoticeState } from '../components/report/reportGenerationNotice';
import { useRunProgress } from '../hooks/useRunProgress';
import { useToast } from '../context/ToastContext';
import { isRunReportable } from '../components/run/runStatus';
import { resolveRunCompletionNotification } from '../components/run/runCompletionNotification';
import { cancelRun, getExportUrl, getRun, getRunRows, makeRunUrgent, rerunFailedRows, startRun } from '../api/client';
import { TextInput } from '../components/ui/TextInput';
import type { RankingRun, RunRow, RunStatus } from '../api/types';

const TERMINAL_STATUSES = new Set(['COMPLETED', 'COMPLETED_WITH_ERRORS', 'CANCELLED']);
const FILTERS = ['All', 'Completed', 'Error-Retry', 'Failed'] as const;
type Filter = (typeof FILTERS)[number];

const FILTER_TO_ROW_STATUS: Record<Filter, string | null> = {
  All: null,
  Completed: 'COMPLETED',
  'Error-Retry': 'ERROR_RETRY',
  Failed: 'FAILED',
};

export function RunDetailPage() {
  const { runId } = useParams<{ runId: string }>();
  const navigate = useNavigate();
  const { progress, refresh: refreshProgress } = useRunProgress(runId ?? null);
  const { showToast } = useToast();

  const [run, setRun] = useState<RankingRun | null>(null);
  const [rows, setRows] = useState<RunRow[]>([]);
  const [filter, setFilter] = useState<Filter>('All');
  const [starting, setStarting] = useState(false);
  // Run queue (2026-11-23): start as urgent / make a waiting run urgent, with a reason the other team sees.
  const [urgentOpen, setUrgentOpen] = useState(false);
  const [urgentReason, setUrgentReason] = useState('');
  const [cancelling, setCancelling] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [uploadModalOpen, setUploadModalOpen] = useState(false);
  const [confirmingRerun, setConfirmingRerun] = useState(false);
  const [rerunning, setRerunning] = useState(false);
  // A failed load used to leave "Loading..." on screen for good (a deleted run, a restart, an expired
  // login) -- now it says why, with a Retry (audit 2026-10-27).
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  // Tracks the last-seen runStatus for THIS runId, purely to detect the edge
  // into a terminal state for the completion toast -- reset alongside the
  // other per-runId state below so switching runs never fires a stale toast.
  const previousStatusRef = useRef<RunStatus | null>(null);

  useEffect(() => {
    // Runs ONLY when runId itself changes (not on every progress poll tick,
    // unlike the rows-fetch effect below) -- clears stale state left over
    // from a PREVIOUSLY viewed run so it never renders for a frame under
    // this run's URL while the fresh fetch is in flight (this route doesn't
    // remount on a param-only navigation between two different runIds).
    setRun(null);
    setRows([]);
    setActionError(null);
    setLoadError(null);
    setConfirmingRerun(false);
    setUrgentOpen(false);
    setUrgentReason('');
    previousStatusRef.current = null;
  }, [runId]);

  useEffect(() => {
    if (!progress) return;
    const notification = resolveRunCompletionNotification(
      previousStatusRef.current,
      progress.runStatus,
      run?.sourceFilename ?? 'run',
    );
    previousStatusRef.current = progress.runStatus;
    if (notification) showToast(notification.message, notification.tone);
  }, [progress, run?.sourceFilename, showToast]);

  useEffect(() => {
    if (!runId) return;
    let cancelled = false;
    getRun(runId)
      .then((data) => {
        if (!cancelled) setRun(data);
      })
      .catch((err: Error) => {
        if (!cancelled) setLoadError(err.message || 'Something went wrong.');
      });
    return () => {
      cancelled = true;
    };
  }, [runId, loadAttempt]);

  useEffect(() => {
    if (!runId) return;
    let cancelled = false;
    getRunRows(runId)
      .then((data) => {
        if (!cancelled) setRows(data);
      })
      .catch((err: Error) => {
        if (!cancelled) setLoadError(err.message || 'Something went wrong.');
      });
    return () => {
      cancelled = true;
    };
    // Re-fetch rows every time progress changes (each poll tick), so the
    // table reflects live rank/status updates while a run is processing.
  }, [runId, progress, loadAttempt]);

  if (!runId) return null;

  const status = progress?.runStatus ?? run?.status;
  const isTerminal = status ? TERMINAL_STATUSES.has(status) : false;
  const isReportable = status ? isRunReportable(status) : false;

  async function handleStart() {
    if (!runId) return;
    setStarting(true);
    setActionError(null);
    try {
      const updated = await startRun(runId, urgentOpen ? { reason: urgentReason.trim() } : undefined);
      setUrgentOpen(false);
      // Merge, don't replace -- startRun's response doesn't include the
      // nested `client` relation (only /runs/:id does), so replacing
      // outright would drop it and crash the client-name display above.
      setRun((prev) => (prev ? { ...prev, ...updated } : updated));
    } catch (err) {
      setActionError((err as Error).message);
    } finally {
      setStarting(false);
    }
  }

  async function handleMakeUrgent() {
    if (!runId) return;
    setStarting(true);
    setActionError(null);
    try {
      const updated = await makeRunUrgent(runId, urgentReason.trim());
      setRun((prev) => (prev ? { ...prev, ...updated } : updated));
      setUrgentOpen(false);
      refreshProgress();
    } catch (err) {
      setActionError((err as Error).message);
    } finally {
      setStarting(false);
    }
  }

  async function handleCancel() {
    if (!runId) return;
    setCancelling(true);
    setActionError(null);
    try {
      const updated = await cancelRun(runId);
      // Same reason as handleStart -- cancelRun's response has no nested `client`.
      setRun((prev) => (prev ? { ...prev, ...updated } : updated));
    } catch (err) {
      setActionError((err as Error).message);
    } finally {
      setCancelling(false);
    }
  }

  // Re-checks only the FAILED keywords, in this same run; the poll loop
  // stopped at the terminal status, so it's restarted here to follow the rerun.
  async function handleRerunFailed() {
    if (!runId) return;
    setRerunning(true);
    setActionError(null);
    try {
      const updated = await rerunFailedRows(runId);
      setRun((prev) => (prev ? { ...prev, ...updated } : updated));
      setConfirmingRerun(false);
      refreshProgress();
    } catch (err) {
      setActionError((err as Error).message);
    } finally {
      setRerunning(false);
    }
  }

  // Manual fallback, not the fix -- the real fix is deriving all status-gated
  // UI from `status` (above) instead of the stale one-time `run` fetch. This
  // just re-fires both fetches immediately for anyone who wants to force a
  // refresh rather than wait for the next poll tick.
  async function handleRefresh() {
    if (!runId) return;
    setRefreshing(true);
    try {
      refreshProgress();
      const updated = await getRun(runId);
      setRun(updated);
    } finally {
      setRefreshing(false);
    }
  }

  const filteredRows = rows.filter((row) => {
    const target = FILTER_TO_ROW_STATUS[filter];
    return target === null || row.status === target;
  });

  const totals = computeTotals(rows);

  return (
    <AppShell>
      <PageHeader
        breadcrumbs={[{ label: 'Runs', to: '/runs' }, { label: run ? `#${run.id.slice(0, 8)}` : '...' }]}
        action={
          <div className="flex items-center gap-3">
            <IconButton title="Refresh run status" onClick={() => void handleRefresh()} disabled={refreshing}>
              <RefreshIcon className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} />
            </IconButton>
            {!isTerminal ? (
            // Branches on the poll-derived `status` (via isTerminal), not
            // run?.status -- run is fetched once via getRun and never
            // refetched, so gating on it directly left this stuck on
            // whatever run.status was at page load (almost always
            // PROCESSING) even after the poll reported a terminal state,
            // permanently hiding Generate Report/Download Excel below. See
            // isReportable's own comment for the same reasoning.
            // No separate "Start Run" button here anymore -- a freshly
            // uploaded run goes straight to the confirm bar below (see its
            // own comment), removing the redundant extra click.
            <div className="flex items-center gap-3">
              <Button variant="ghost" disabled={cancelling || starting} onClick={handleCancel}>
                {cancelling && <Spinner />}
                Cancel Run
              </Button>
            </div>
          ) : (
            // Generate Report and Download Excel only appear once the run
            // is genuinely reportable (COMPLETED | COMPLETED_WITH_ERRORS) --
            // the same existing definition already used elsewhere in this
            // app, not the broader "isTerminal" (which also includes
            // CANCELLED, a run that was never completed and has nothing to
            // report or download). Cancel stays in the same action area,
            // disabled -- it's the same button/API as above, just inert
            // here since cancelRun only ever accepts UPLOADED/PROCESSING.
            isReportable && (
              <div className="flex items-center gap-3">
                {status === 'COMPLETED_WITH_ERRORS' && totals.failed > 0 && (
                  <Button variant="secondary" disabled={rerunning} onClick={() => setConfirmingRerun(true)}>
                    Rerun failed ({totals.failed})
                  </Button>
                )}
                <a href={getExportUrl(runId)}>
                  <Button variant="secondary">Download Excel</Button>
                </a>
                <Button onClick={() => setUploadModalOpen(true)}>Upload Verified Excel</Button>
                <Button variant="ghost" disabled title="This run has already finished -- nothing to cancel">
                  Cancel Run
                </Button>
              </div>
            )
          )}
          </div>
        }
      />

      {/*
        Shown immediately for any freshly-uploaded run -- no separate
        "Start Run" click needed to reveal this first (that extra step was
        removed: Upload -> Confirm Start Run is now the whole flow, not
        Upload -> Start Run -> Confirm Start Run). "Cancel Run" in the
        header above already covers backing out from here, so this bar only
        needs the one forward action -- a second Cancel right next to it
        would just be a redundant duplicate of the same button.
      */}
      {status === 'UPLOADED' && run && (
        <div className="mt-3 flex flex-wrap items-center justify-end gap-3 text-sm">
          <span className="font-medium text-amber-300">
            Process {run.totalRows} row{run.totalRows === 1 ? '' : 's'} &mdash; confirm?
          </span>
          <label className="flex cursor-pointer items-center gap-2 text-[var(--color-ink-muted)]">
            <input type="checkbox" className="h-4 w-4 accent-rose-400" checked={urgentOpen} onChange={(e) => setUrgentOpen(e.target.checked)} />
            Urgent
          </label>
          {urgentOpen && (
            <div className="w-64">
              <TextInput value={urgentReason} onChange={(e) => setUrgentReason(e.target.value)} placeholder="Why? (the other team sees this)" autoFocus />
            </div>
          )}
          <Button disabled={starting || cancelling || (urgentOpen && urgentReason.trim().length < 3)} onClick={handleStart}>
            {starting && <Spinner />}
            {urgentOpen ? 'Start as urgent' : 'Confirm Start Run'}
          </Button>
        </div>
      )}

      {status === 'QUEUED' && run && (
        <Card className="mt-6 p-5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <p className="font-semibold text-[var(--color-ink)]">
                Waiting in the run queue{progress?.queuePosition ? ` · #${progress.queuePosition} in line` : ''}
                {(progress?.urgent ?? run.urgent) && <span className="ml-2 text-sm font-medium text-rose-300">Urgent</span>}
              </p>
              <p className="mt-1 text-sm text-[var(--color-ink-muted)]">
                Runs check one after another so both teams share the same account fairly. This one starts on its own when its turn comes; you can
                leave this page. See the whole queue on the <Link to="/runs" className="text-brand-300 hover:text-brand-200">Runs</Link> page.
              </p>
            </div>
            {!(progress?.urgent ?? run.urgent) &&
              (urgentOpen ? (
                <div className="flex flex-wrap items-center gap-2">
                  <div className="w-64">
                    <TextInput value={urgentReason} onChange={(e) => setUrgentReason(e.target.value)} placeholder="Why? (the other team sees this)" autoFocus />
                  </div>
                  <Button variant="ghost" onClick={() => setUrgentOpen(false)}>
                    Cancel
                  </Button>
                  <Button disabled={starting || urgentReason.trim().length < 3} onClick={handleMakeUrgent}>
                    {starting && <Spinner />}
                    Move to front
                  </Button>
                </div>
              ) : (
                <Button variant="secondary" onClick={() => setUrgentOpen(true)}>
                  Make urgent
                </Button>
              ))}
          </div>
        </Card>
      )}

      {confirmingRerun && status === 'COMPLETED_WITH_ERRORS' && totals.failed > 0 && (
        <div className="mt-3 flex flex-wrap items-center justify-end gap-3 text-sm">
          <span className="font-medium text-amber-300">
            Re-check {totals.failed} failed keyword{totals.failed === 1 ? '' : 's'} &mdash; up to {totals.failed * 3} DataForSEO requests. Finished keywords are kept. Confirm?
          </span>
          <Button variant="ghost" disabled={rerunning} onClick={() => setConfirmingRerun(false)}>
            Cancel
          </Button>
          <Button disabled={rerunning} onClick={handleRerunFailed}>
            {rerunning && <Spinner />}
            Confirm Rerun
          </Button>
        </div>
      )}

      {loadError && (
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <InlineError message={`Couldn't load this run: ${loadError}`} />
          <Button
            variant="secondary"
            className="!py-1 text-xs"
            onClick={() => {
              setLoadError(null);
              setLoadAttempt((n) => n + 1);
            }}
          >
            Retry
          </Button>
        </div>
      )}
      <InlineError message={actionError} className="mt-2" />

      {progress && !isTerminal && status !== 'QUEUED' && (
        <div className="mt-6">
          <ProcessingSummary progress={progress} />
        </div>
      )}

      {isTerminal && run && status && (
        <div className="mt-6">
          {/* status (poll-derived), not run.status -- run.status can still
              be stale here (e.g. PROCESSING) since run is only ever
              re-fetched on user-initiated Start/Cancel, not on each poll
              tick. Passing the stale value silently mislabeled a
              COMPLETED_WITH_ERRORS run as plain "Completed" (falls through
              to CompletedSummary's default tone). */}
          <CompletedSummary status={status} totalRows={totals.total} failedCount={totals.failed} completedAt={run.completedAt} />
        </div>
      )}

      {!isTerminal && (
        <Card className="mt-6 p-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <p className="font-semibold text-[var(--color-ink)]">{run?.sourceFilename ?? 'Loading...'}</p>
              <p className="mt-1 text-xs text-[var(--color-ink-faint)]">
                {/* run.client.name -- this run's OWN client, never the
                    currently-active one from the header switcher, which
                    can differ if the user switches clients while still
                    viewing this exact run. */}
                {run && `Created ${new Date(run.createdAt).toLocaleString()}${run.client ? ` · ${run.client.name}` : ''}`}
              </p>
            </div>
            <div className="flex items-center gap-5">
              {run && (
                <div className="text-right">
                  <p className="font-mono text-3xl font-bold leading-none text-[var(--color-ink)]">{run.totalRows}</p>
                  <p className="mt-1 text-[10px] font-semibold uppercase tracking-widest text-[var(--color-ink-faint)]">Rows</p>
                </div>
              )}
              {status && <StatusBadge status={status} />}
            </div>
          </div>
        </Card>
      )}

      {isTerminal && (
        <div className="mt-6 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
          <StatTile label="Total" value={totals.total} />
          <StatTile label="Top 3" value={totals.top3} accent="text-brand-300" />
          <StatTile label="Top 10" value={totals.top10} accent="text-blue-300" />
          <StatTile label="Avg Rank" value={totals.avgRank ?? '—'} />
          <StatTile label="Not in 100" value={totals.notIn100} accent="text-rose-300" />
        </div>
      )}

      <Card className="mt-4 overflow-hidden p-0">
        {isTerminal && (
          <div className="flex flex-wrap items-center gap-3 border-b border-[var(--color-border)] px-6 py-4">
            <span className="eyebrow-label">Filter</span>
            <FilterPills options={FILTERS} value={filter} onChange={setFilter} />
          </div>
        )}
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b border-[var(--color-border)] eyebrow-label">
              <th className="cell-compact">Keyword</th>
              <th className="cell-compact">Location</th>
              <th className="cell-compact">Lang</th>
              <th className="cell-compact">Status</th>
              <th className="cell-compact">Rank</th>
              <th className="cell-compact">Ranking URL</th>
            </tr>
          </thead>
          <tbody>
            {filteredRows.map((row) => (
              <tr key={row.id} className="border-b border-[var(--color-border)] last:border-0 even:bg-[var(--color-surface-2)]/40">
                <td className="cell-compact text-[var(--color-ink)]">{row.keyword}</td>
                <td className="cell-compact text-[var(--color-ink-muted)]">{row.locationName}</td>
                <td className="cell-compact text-[var(--color-ink-muted)]">{row.languageName}</td>
                <td className="cell-compact">
                  <StatusBadge status={row.status} />
                </td>
                <td className="cell-compact font-mono text-[var(--color-ink)]">
                  {formatRank(row.rankDisplay)}
                  {row.serpCheck?.status === 'suspect' && (
                    <span
                      title="Google's results page for this keyword didn't look like its usual page, even when asked again (possibly a 'poisoned' page). Check this rank by hand."
                      className="ml-1.5 whitespace-nowrap font-sans text-[11px] font-medium text-amber-300"
                    >
                      ⚠ unconfirmed
                    </span>
                  )}
                  {row.serpCheck?.status.startsWith('recheck_') && row.serpCheck.keptRank == null && row.serpCheck.previousRank != null && (
                    <span
                      title={`Ranked #${row.serpCheck.previousRank} last time. Not found now, even when asked again 15 seconds later. Serper says a missing result means "not seen this time", not a confirmed drop -- check this one by hand.`}
                      className="ml-1.5 whitespace-nowrap font-sans text-[11px] font-medium text-amber-300"
                    >
                      ⚠ not seen (was #{row.serpCheck.previousRank})
                    </span>
                  )}
                  {row.serpCheck?.status.startsWith('recheck_') && row.serpCheck.keptRank != null && (
                    <span
                      title={`Ranked #${row.serpCheck.previousRank} last time and dropped sharply, so it was asked again 15 seconds later: ${row.serpCheck.firstRank ?? 'not found'} then ${row.serpCheck.status === 'recheck_failed' ? 'no answer' : (row.serpCheck.secondRank ?? 'not found')}. The better one is shown.`}
                      className="ml-1.5 whitespace-nowrap font-sans text-[11px] text-[var(--color-ink-faint)]"
                    >
                      ↻ asked twice
                    </span>
                  )}
                </td>
                <td className="max-w-xs truncate cell-compact">
                  {row.rankingUrl ? (
                    <a href={row.rankingUrl} target="_blank" rel="noreferrer" className="text-brand-300 hover:text-brand-200">
                      {row.rankingUrl}
                    </a>
                  ) : (
                    <span className="text-[var(--color-ink-faint)]">&mdash;</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      {runId && <RunDebugPanel runId={runId} />}

      <p className="mt-3 text-xs text-[var(--color-ink-faint)]">
        <Link to="/runs" className="hover:text-[var(--color-ink-muted)]">
          &larr; Back to Runs
        </Link>
      </p>

      <VerifiedExcelUploadModal
        open={uploadModalOpen}
        runId={runId}
        onClose={() => setUploadModalOpen(false)}
        onProcessed={(report, summary) =>
          navigate(`/reports/${report.id}/analytics`, { state: { generationNotice: describeReportGeneration(summary) } satisfies ReportGenerationNoticeState })
        }
      />
    </AppShell>
  );
}

function formatRank(rankDisplay: string | null): string {
  if (!rankDisplay) return '—';
  return Number.isNaN(Number(rankDisplay)) ? rankDisplay : `#${rankDisplay}`;
}

function computeTotals(rows: RunRow[]) {
  const ranked = rows.filter((r) => r.rankDisplay !== null && !Number.isNaN(Number(r.rankDisplay)));
  const ranks = ranked.map((r) => Number(r.rankDisplay));
  const avgRank = ranks.length > 0 ? Math.round((ranks.reduce((a, b) => a + b, 0) / ranks.length) * 10) / 10 : null;
  return {
    total: rows.length,
    top3: ranks.filter((r) => r <= 3).length,
    top10: ranks.filter((r) => r <= 10).length,
    avgRank,
    notIn100: rows.length - ranked.length,
    failed: rows.filter((r) => r.status === 'FAILED').length,
  };
}
