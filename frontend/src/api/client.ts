import type {
  ClientInsights,
  Portfolio,
  ReportType,
  RunQueue,
  RunSlot,
  RunSlotClash,
  RunSlotStartResult,
  BaselineClientPreview,
  BaselinePreview,
  BaselineRecord,
  ClientRecord,
  ConsolidatedSettings,
  CreateClientInput,
  CreateRunResult,
  EmailVariant,
  NotificationsResponse,
  OverviewData,
  RankingReport,
  RankingReportListItem,
  RankingRun,
  ReportBaselineInfo,
  ReportConsolidatedInfo,
  RunProgress,
  RunRow,
  SentReportPreview,
  SessionInfo,
  UpdateClientInput,
  ValidateRunFileResult,
  WelcomeEmailRecord,
  WelcomeInput,
  WelcomeTemplate,
} from './types';

// Local dev: Vite proxies /api to the local backend (same origin), so this
// stays relative. Once the frontend and backend are hosted separately (e.g.
// Vercel + Railway), VITE_API_BASE_URL points this at the real backend URL --
// set at build time, baked into the deployed bundle.
const BASE = `${import.meta.env?.VITE_API_BASE_URL ?? ''}/api`;

/**
 * Every request goes through this instead of bare `fetch` so the session
 * cookie is always included -- required once frontend/backend are on
 * separate hosts (cross-origin), harmless as a same-origin default locally.
 * Centralized here rather than added ad hoc per call so no endpoint can
 * accidentally be added later without it.
 */
function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  const method = (init?.method ?? 'GET').toUpperCase();
  const request = () => fetch(`${BASE}${path}`, { ...init, credentials: 'include' });
  return (method === 'GET' ? withRetry(request) : request()).then((res) => {
    // The login ran out while the page was open: every request just failed with "Not authenticated"
    // (audit 2026-10-27). The session is cleared so the sign-in guard sends the user to the login page.
    if (res.status === 401 && !path.startsWith('/auth/') && typeof window !== 'undefined') window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
    return res;
  });
}

/** Fired when the server says the login has run out (see SessionContext). */
export const SESSION_EXPIRED_EVENT = 'serp:session-expired';

/** Statuses a restarting/redeploying backend answers with for a few seconds. */
const RETRYABLE_STATUSES = new Set([502, 503, 504]);
const RETRY_DELAYS_MS = [800, 2000, 4000];

/**
 * Read-only (GET) requests are retried when the backend is briefly
 * unreachable -- a Railway deploy/restart, a network blip. Before this, one
 * failed GET during a deploy made a list page show "No reports yet" as if the
 * data were gone (2026-10-16). Writes are never retried: repeating one could
 * apply it twice.
 */
export async function withRetry(request: () => Promise<Response>, delaysMs: number[] = RETRY_DELAYS_MS): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await request();
      if (!RETRYABLE_STATUSES.has(res.status) || attempt >= delaysMs.length) return res;
    } catch (err) {
      if (attempt >= delaysMs.length) throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, delaysMs[attempt]));
  }
}

async function handle<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const body = await res.json().catch(() => ({}) as { error?: string });
    throw new Error(body.error ?? `Request failed with status ${res.status}`);
  }
  return res.json() as Promise<T>;
}

// -- Auth / workspace -------------------------------------------------------

export async function login(email: string, password: string): Promise<SessionInfo> {
  const res = await apiFetch('/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  return handle<SessionInfo>(res);
}

export async function logout(): Promise<void> {
  await apiFetch('/auth/logout', { method: 'POST' });
}

/** Null (not a throw) when there's no valid session -- callers use this to decide whether to show the login page, not to handle an error. */
export async function getMe(): Promise<SessionInfo | null> {
  const res = await apiFetch('/auth/me');
  if (res.status === 401) return null;
  return handle<SessionInfo>(res);
}

export async function getClients(workspaceId: string): Promise<ClientRecord[]> {
  const res = await apiFetch(`/clients?workspaceId=${encodeURIComponent(workspaceId)}`);
  return handle<ClientRecord[]>(res);
}

// -- Client Management ------------------------------------------------------
// Distinct from getClients (the dropdown query): includes inactive clients
// (and, optionally, archived ones) plus each client's ClickUp mapping.

export async function getClientsForManagement(workspaceId: string, options?: { includeArchived?: boolean }): Promise<ClientRecord[]> {
  const params = new URLSearchParams({ workspaceId, includeInactive: 'true' });
  if (options?.includeArchived) params.set('includeArchived', 'true');
  const res = await apiFetch(`/clients?${params.toString()}`);
  return handle<ClientRecord[]>(res);
}

export async function createClient(input: CreateClientInput): Promise<ClientRecord> {
  const res = await apiFetch('/clients', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  return handle<ClientRecord>(res);
}

export async function updateClient(clientId: string, input: UpdateClientInput): Promise<ClientRecord> {
  const res = await apiFetch(`/clients/${clientId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  return handle<ClientRecord>(res);
}

export async function activateClient(clientId: string): Promise<ClientRecord> {
  const res = await apiFetch(`/clients/${clientId}/activate`, { method: 'PATCH' });
  return handle<ClientRecord>(res);
}

export async function deactivateClient(clientId: string): Promise<ClientRecord> {
  const res = await apiFetch(`/clients/${clientId}/deactivate`, { method: 'PATCH' });
  return handle<ClientRecord>(res);
}

export async function archiveClient(clientId: string): Promise<ClientRecord> {
  const res = await apiFetch(`/clients/${clientId}/archive`, { method: 'PATCH' });
  return handle<ClientRecord>(res);
}

export async function restoreClient(clientId: string): Promise<ClientRecord> {
  const res = await apiFetch(`/clients/${clientId}/restore`, { method: 'PATCH' });
  return handle<ClientRecord>(res);
}

export async function getOverview(workspaceId: string, clientId?: string): Promise<OverviewData> {
  const params = new URLSearchParams({ workspaceId });
  if (clientId) params.set('clientId', clientId);
  const res = await apiFetch(`/overview?${params.toString()}`);
  return handle<OverviewData>(res);
}

export async function createRun(clientId: string, file: File): Promise<CreateRunResult> {
  const formData = new FormData();
  formData.append('clientId', clientId);
  formData.append('file', file);
  const res = await apiFetch('/runs', { method: 'POST', body: formData });
  return handle<CreateRunResult>(res);
}

/** Preview only -- parses the file server-side but creates nothing. */
export async function validateRunFile(clientId: string, file: File): Promise<ValidateRunFileResult> {
  const formData = new FormData();
  formData.append('clientId', clientId);
  formData.append('file', file);
  const res = await apiFetch('/runs/validate', { method: 'POST', body: formData });
  return handle<ValidateRunFileResult>(res);
}

/** Puts the run in the shared run queue (it starts straight away when nothing else is checking). */
export async function startRun(runId: string, urgent?: { reason: string }): Promise<RankingRun> {
  const res = await apiFetch(`/runs/${runId}/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(urgent ? { urgent: true, reason: urgent.reason } : {}),
  });
  return handle<RankingRun>(res);
}

/** Moves a waiting run to the front of the queue; the other team sees the reason. */
export async function makeRunUrgent(runId: string, reason: string): Promise<RankingRun> {
  const res = await apiFetch(`/runs/${runId}/urgent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason }),
  });
  return handle<RankingRun>(res);
}

export async function getRunQueue(): Promise<RunQueue> {
  return handle<RunQueue>(await apiFetch('/runs/queue'));
}

// -- Client view + portfolio (2026-11-23) ------------------------------------

export async function getClientInsights(clientId: string): Promise<ClientInsights> {
  return handle<ClientInsights>(await apiFetch(`/insights/clients/${clientId}`));
}

export async function getPortfolio(workspaceId: string): Promise<Portfolio> {
  return handle<Portfolio>(await apiFetch(`/insights/portfolio?workspaceId=${encodeURIComponent(workspaceId)}`));
}

// -- Run slots (2026-11-23) --------------------------------------------------

export async function getRunSlots(): Promise<RunSlot[]> {
  return handle<RunSlot[]>(await apiFetch('/run-slots'));
}

export async function bookRunSlot(input: {
  workspaceId: string;
  startsAt: string;
  durationMinutes: number;
  repeatDays: number | null;
  clientIds: string[];
  note?: string;
}): Promise<{ slot: RunSlot; clashes: RunSlotClash[] }> {
  const res = await apiFetch('/run-slots', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
  return handle<{ slot: RunSlot; clashes: RunSlotClash[] }>(res);
}

export async function checkRunSlotClashes(workspaceId: string, startsAt: string, durationMinutes: number): Promise<RunSlotClash[]> {
  const params = new URLSearchParams({ workspaceId, startsAt, durationMinutes: String(durationMinutes) });
  return handle<RunSlotClash[]>(await apiFetch(`/run-slots/clashes?${params.toString()}`));
}

export async function deleteRunSlot(id: string): Promise<void> {
  const res = await apiFetch(`/run-slots/${id}`, { method: 'DELETE' });
  if (!res.ok) await handle(res);
}

/** "Start all": every client's run goes into the run queue. */
export async function startRunSlot(id: string): Promise<RunSlotStartResult> {
  return handle<RunSlotStartResult>(await apiFetch(`/run-slots/${id}/start`, { method: 'POST' }));
}

/** Re-checks only the run's failed keywords, in the same run. Finished keywords are kept and not re-requested. */
export async function rerunFailedRows(runId: string): Promise<RankingRun & { resetCount: number }> {
  const res = await apiFetch(`/runs/${runId}/rerun-failed`, { method: 'POST' });
  return handle<RankingRun & { resetCount: number }>(res);
}

export async function cancelRun(runId: string): Promise<RankingRun> {
  const res = await apiFetch(`/runs/${runId}/cancel`, { method: 'POST' });
  return handle<RankingRun>(res);
}

export async function getRuns(clientId: string): Promise<RankingRun[]> {
  const res = await apiFetch(`/runs?clientId=${encodeURIComponent(clientId)}`);
  return handle<RankingRun[]>(res);
}

export async function deleteRun(runId: string): Promise<void> {
  const res = await apiFetch(`/runs/${runId}`, { method: 'DELETE' });
  if (!res.ok) await handle<never>(res);
}

export async function getRun(runId: string): Promise<RankingRun> {
  const res = await apiFetch(`/runs/${runId}`);
  return handle<RankingRun>(res);
}

export async function getRunRows(runId: string): Promise<RunRow[]> {
  const res = await apiFetch(`/runs/${runId}/rows`);
  return handle<RunRow[]>(res);
}

/** "Debug details" on the run page: what DataForSEO answered for each keyword (backend/dataforseo/runDiagnostics.ts). */
export interface RunDiagnostics {
  engine: string;
  rows: {
    keyword: string;
    location: string;
    status: string;
    rank: string | null;
    rankingUrl: string | null;
    clientDomain: string | null;
    otherSite: boolean;
    pageCheck?: { status: string; share: number | null; retried: boolean; previousRank?: number | null; firstRank?: number | null; secondRank?: number | null; keptRank?: number | null } | null;
    readings?: { ranks: string[]; used: string | null } | null;
    attempts: { attempt: number; statusCode: number | null; outcome: string; pages: number | null; organic: number | null; redirects: number | null; error: string | null; at: string }[];
  }[];
  summary: {
    keywords: number;
    tries: number;
    byStatusCode: { code: number | null; meaning: string; tries: number; avgPages: number | null }[];
    earlyStops: number;
    otherSiteMatches: number;
    redirects: number;
    organic: number;
    rawGone: number;
    /** Redirect links turned into real addresses by DataForSEO's free converter. */
    converted?: number;
    /** Poisoned-page check: compared with the previous run / asked again / really changed / still unconfirmed. */
    pageCheck?: { checked: number; reAsked: number; changed: number; unconfirmed: number };
    dropRecheck?: { asked: number; better: number; notSeen: number };
  };
}

export async function getRunDebug(runId: string): Promise<RunDiagnostics> {
  const res = await apiFetch(`/runs/${runId}/debug`);
  return handle<RunDiagnostics>(res);
}

export async function getRunProgress(runId: string): Promise<RunProgress> {
  const res = await apiFetch(`/runs/${runId}/progress`);
  return handle<RunProgress>(res);
}

export function getExportUrl(runId: string): string {
  return `${BASE}/runs/${runId}/export`;
}

/** Returned when a SENT report would be changed -- the dashboard shows the Continue / Cancel warning. */
export interface ResendInfo {
  sendCount: number;
  lastSentAt: string | null;
}

/** What a (re)generated report compares against, returned alongside it. */
export interface ReportGenerationSummary {
  /** false = the run's first report; true = an existing report was rebuilt in place. */
  regenerated: boolean;
  /** Rows whose rank/status/URL changed with this upload; null for a Regenerate without a file. */
  rowsChanged: number | null;
  previousBaseline: { id: string; baselineDate: string; sourceFilename: string } | null;
}

export interface UploadVerifiedExcelOutcome {
  outcome: 'CREATED' | 'UPDATED' | 'NEEDS_RESEND_CONFIRM' | 'LOCKED' | 'DUPLICATE' | 'RUN_NOT_COMPLETED' | 'UNMATCHED_ROWS' | 'ERROR';
  report?: RankingReport;
  summary?: ReportGenerationSummary;
  /** Only for NEEDS_RESEND_CONFIRM: how often / when the report already went out. */
  resend?: ResendInfo;
  existingReportId?: string;
  unmatchedKeywords?: string[];
  message?: string;
}

/**
 * The new workflow's one upload step: the backend automatically compares
 * this verified Excel against the client's previous verified Excel, builds
 * the PDF, and drafts the email -- no separate Generate Report/Build Report
 * call needed. See backend/reporting/processVerifiedExcelUpload.ts.
 */
export async function uploadVerifiedExcel(runId: string, file: File, options: { confirmResend?: boolean } = {}): Promise<UploadVerifiedExcelOutcome> {
  const formData = new FormData();
  formData.append('file', file);
  if (options.confirmResend) formData.append('confirmResend', 'true');
  const res = await apiFetch(`/runs/${runId}/verified-excel`, { method: 'POST', body: formData });
  const body = await res.json().catch(() => ({}));
  if (res.status === 201 || res.status === 200) {
    return {
      outcome: res.status === 201 ? 'CREATED' : 'UPDATED',
      report: body.report as RankingReport,
      summary: { regenerated: Boolean(body.regenerated), rowsChanged: body.rowsChanged ?? null, previousBaseline: body.previousBaseline ?? null },
    };
  }
  if (res.status === 409 && body.code === 'RESEND_CONFIRMATION_REQUIRED') {
    return { outcome: 'NEEDS_RESEND_CONFIRM', message: body.error, resend: { sendCount: body.sendCount ?? 1, lastSentAt: body.lastSentAt ?? null } };
  }
  // A report being sent, a rejected one, or one a newer report already compares against.
  if (res.status === 409 && typeof body.code === 'string' && body.code !== 'DUPLICATE_REPORT') {
    return { outcome: 'LOCKED', message: body.error, existingReportId: body.existingReportId };
  }
  if (res.status === 409 && typeof body.existingReportId === 'string') {
    return { outcome: 'DUPLICATE', existingReportId: body.existingReportId, message: body.error };
  }
  if (res.status === 409) return { outcome: 'RUN_NOT_COMPLETED', message: body.error };
  if (res.status === 422 && Array.isArray(body.unmatchedKeywords)) {
    return { outcome: 'UNMATCHED_ROWS', unmatchedKeywords: body.unmatchedKeywords, message: body.error };
  }
  return { outcome: 'ERROR', message: body.error ?? `Request failed with status ${res.status}` };
}

// -- Reports --------------------------------------------------------------

export type CreateReportOutcome =
  | { outcome: 'CREATED'; report: RankingReport }
  | { outcome: 'DUPLICATE'; existingReportId: string }
  | { outcome: 'RUN_NOT_FOUND' }
  | { outcome: 'RUN_NOT_COMPLETED'; message: string }
  | { outcome: 'ERROR'; message: string };

/**
 * Pure response interpreter, separated from the fetch call so it can be unit
 * tested without mocking the network. Mirrors exactly what
 * backend/api/routes/reports.ts's POST / returns for each case.
 */
export function interpretCreateReportResponse(status: number, body: Record<string, unknown>): CreateReportOutcome {
  if (status === 201) {
    return { outcome: 'CREATED', report: body.report as RankingReport };
  }
  if (status === 404) {
    return { outcome: 'RUN_NOT_FOUND' };
  }
  if (status === 409 && typeof body.existingReportId === 'string') {
    return { outcome: 'DUPLICATE', existingReportId: body.existingReportId };
  }
  if (status === 409) {
    return { outcome: 'RUN_NOT_COMPLETED', message: (body.error as string) ?? 'Run is not completed' };
  }
  return { outcome: 'ERROR', message: (body.error as string) ?? `Request failed with status ${status}` };
}

/** Step 1 of the report wizard: creates the report and eagerly computes analytics. No Claude call. */
export async function createReport(runId: string, previousRunId?: string, previousBaselineId?: string): Promise<CreateReportOutcome> {
  const res = await apiFetch('/reports', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ runId, previousRunId, previousBaselineId }),
  });
  const body = await res.json().catch(() => ({}));
  return interpretCreateReportResponse(res.status, body);
}

export async function getReports(clientId: string): Promise<RankingReportListItem[]> {
  const res = await apiFetch(`/reports?clientId=${encodeURIComponent(clientId)}`);
  return handle<RankingReportListItem[]>(res);
}

export async function getReport(reportId: string): Promise<RankingReport> {
  const res = await apiFetch(`/reports/${reportId}`);
  return handle<RankingReport>(res);
}

export interface DraftGenerationResult {
  outcome: 'SUCCESS' | 'VALIDATION_ERROR' | 'CALL_ERROR';
  errorMessage?: string;
}

export interface BuildReportResult {
  outcome: 'SUCCESS';
  clientPdfPath: string;
}

/**
 * "Build Report" wizard step: PENDING_ANALYSIS|ANALYSIS_READY -> REPORT_READY.
 * Deterministic, no Claude. Generates the client-facing PDF once and stores
 * it server-side -- fetch it via getReportPdfUrl, never regenerate it.
 */
export async function buildReport(reportId: string): Promise<BuildReportResult> {
  const res = await apiFetch(`/reports/${reportId}/build-report`, { method: 'POST' });
  return handle<BuildReportResult>(res);
}

/** URL for the stored PDF artifact -- the SAME file previewed and later attached to the email. */
export function getReportPdfUrl(reportId: string): string {
  return `${BASE}/reports/${reportId}/pdf`;
}

// -- Consolidated report (2026-11-10) ----------------------------------------

export async function getConsolidatedSettings(clientId: string): Promise<ConsolidatedSettings> {
  return handle<ConsolidatedSettings>(await apiFetch(`/clients/${clientId}/consolidated`));
}

export async function setConsolidatedEnabled(clientId: string, enabled: boolean): Promise<ConsolidatedSettings> {
  const res = await apiFetch(`/clients/${clientId}/consolidated`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled }),
  });
  return handle<ConsolidatedSettings>(res);
}

/** Client Management's report type: normal PDF, consolidated Excel, or not confirmed yet. */
export async function setClientReportType(clientId: string, reportType: ReportType): Promise<ConsolidatedSettings> {
  const res = await apiFetch(`/clients/${clientId}/consolidated`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reportType }),
  });
  return handle<ConsolidatedSettings>(res);
}

/** The client's last consolidated Excel -- every later consolidated report adds a column to it. */
export async function uploadConsolidatedHistory(clientId: string, file: File): Promise<ConsolidatedSettings & { newestLabel: string }> {
  const formData = new FormData();
  formData.append('file', file);
  const res = await apiFetch(`/clients/${clientId}/consolidated/history`, { method: 'POST', body: formData });
  return handle<ConsolidatedSettings & { newestLabel: string }>(res);
}

export function getConsolidatedHistoryFileUrl(clientId: string): string {
  return `${BASE}/clients/${clientId}/consolidated/history/file`;
}

export async function getReportConsolidatedInfo(reportId: string): Promise<ReportConsolidatedInfo> {
  return handle<ReportConsolidatedInfo>(await apiFetch(`/reports/${reportId}/consolidated/info`));
}

/** The consolidated Excel this report sends (built fresh from the client's history + this report's ranks). */
export function getReportConsolidatedUrl(reportId: string): string {
  return `${BASE}/reports/${reportId}/consolidated`;
}

// -- Baseline Report (2026-11-10) --------------------------------------------

export async function getReportBaselineInfo(reportId: string): Promise<ReportBaselineInfo> {
  return handle<ReportBaselineInfo>(await apiFetch(`/reports/${reportId}/baseline-report/info`));
}

/** The Baseline Report Excel this report sends (built fresh each time). */
export function getReportBaselineUrl(reportId: string, copy: 'internal' | 'client' = 'internal'): string {
  return `${BASE}/reports/${reportId}/baseline-report${copy === 'client' ? '?copy=client' : ''}`;
}

/** The team's Keyword Planner download (.csv / .xlsx) -- volume and competition for the client's keywords. */
export async function uploadKeywordPlannerFile(reportId: string, file: File): Promise<ReportBaselineInfo> {
  const formData = new FormData();
  formData.append('file', file);
  return handle<ReportBaselineInfo>(await apiFetch(`/reports/${reportId}/baseline-report/keyword-planner`, { method: 'POST', body: formData }));
}

/** The same numbers straight from the Google Ads API (only once it's set up on the server). */
export async function fetchGoogleAdsVolumes(reportId: string): Promise<ReportBaselineInfo> {
  return handle<ReportBaselineInfo>(await apiFetch(`/reports/${reportId}/baseline-report/google-ads`, { method: 'POST' }));
}

// -- Baseline Report tab on Domain Intelligence (2026-11-13) ------------------

export type BaselineJobState = 'checking' | 'volumes' | 'ready' | 'failed';

export interface BaselineJob {
  id: string;
  /** The team's edited client copy (2026-11-27) -- the email sends it instead of the dashboard's; null = none. */
  editedFile: { name: string; by: string | null; at: string } | null;
  clientName: string;
  domain: string | null;
  country: string;
  createdAt: string;
  createdBy: string | null;
  state: BaselineJobState;
  total: number;
  done: number;
  ranked: number;
  failed: number;
  volumes: 'fetched' | 'fetching' | 'failed' | 'not_set_up' | 'waiting';
  volumesError: string | null;
  runId: string;
  /** The email to the new client -- sent once. */
  email: {
    state: 'not_sent' | 'sending' | 'sent';
    sentAt: string | null;
    sentBy: string | null;
    to: string[];
    cc: string[];
    subject: string | null;
    error: string | null;
    clickupTaskUrl: string | null;
    defaultSubject: string;
    defaultBody: string;
  };
}

/** The client copy's contents, for "Preview client copy". */
export async function getBaselineJobPreview(id: string): Promise<BaselineClientPreview> {
  return handle<BaselineClientPreview>(await apiFetch(`/baseline-jobs/${id}/preview`));
}

/** Upload the team's edited client copy (.xlsx): the email sends it instead of the dashboard's. */
export async function uploadBaselineClientFile(id: string, file: File): Promise<BaselineJob> {
  const formData = new FormData();
  formData.append('file', file);
  return handle<BaselineJob>(await apiFetch(`/baseline-jobs/${id}/client-file`, { method: 'POST', body: formData }));
}

/** Back to the dashboard's own client copy. */
export async function removeBaselineClientFile(id: string): Promise<BaselineJob> {
  return handle<BaselineJob>(await apiFetch(`/baseline-jobs/${id}/client-file`, { method: 'DELETE' }));
}

export async function previewBaselineClientFile(id: string): Promise<WorkbookPreview> {
  return handle<WorkbookPreview>(await apiFetch(`/baseline-jobs/${id}/client-file/preview`));
}

/** Emails the client copy to the new client through ClickUp (once). */
export async function sendBaselineJobEmail(
  id: string,
  input: { to: string; cc: string; clickupTask: string; subject: string; body: string },
): Promise<BaselineJob> {
  return handle<BaselineJob>(
    await apiFetch(`/baseline-jobs/${id}/send`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }),
  );
}

export async function getBaselineJobs(workspaceId: string): Promise<BaselineJob[]> {
  return handle<BaselineJob[]>(await apiFetch(`/baseline-jobs?workspaceId=${encodeURIComponent(workspaceId)}`));
}

export async function getBaselineJob(id: string): Promise<BaselineJob> {
  return handle<BaselineJob>(await apiFetch(`/baseline-jobs/${id}`));
}

/** Starts one: the keywords pasted and/or an Excel with a "Keywords" column. */
export async function startBaselineJob(input: {
  workspaceId: string;
  clientName: string;
  websiteUrl: string;
  country: string;
  keywords: string;
  file: File | null;
}): Promise<BaselineJob> {
  const formData = new FormData();
  formData.append('workspaceId', input.workspaceId);
  formData.append('clientName', input.clientName);
  formData.append('websiteUrl', input.websiteUrl);
  formData.append('country', input.country);
  formData.append('keywords', input.keywords);
  if (input.file) formData.append('file', input.file);
  return handle<BaselineJob>(await apiFetch('/baseline-jobs', { method: 'POST', body: formData }));
}

/** copy "client" = the copy for the client (no Number of Result / SERP result); default the team's full copy. */
export async function downloadBaselineJob(id: string, copy: 'internal' | 'client' = 'internal'): Promise<Blob> {
  const res = await apiFetch(`/baseline-jobs/${id}/download${copy === 'client' ? '?copy=client' : ''}`);
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error((body as { error?: string } | null)?.error ?? `Download failed (${res.status})`);
  }
  return res.blob();
}

export async function retryBaselineVolumes(id: string): Promise<BaselineJob> {
  return handle<BaselineJob>(await apiFetch(`/baseline-jobs/${id}/volumes`, { method: 'POST' }));
}

export async function uploadBaselineKeywordPlanner(id: string, file: File): Promise<BaselineJob> {
  const formData = new FormData();
  formData.append('file', file);
  return handle<BaselineJob>(await apiFetch(`/baseline-jobs/${id}/keyword-planner`, { method: 'POST', body: formData }));
}

/** The uploaded custom report PDF, and each extra attachment (a PDF opens in the tab, Excel downloads). */
export function getCustomPdfUrl(reportId: string): string {
  return `${BASE}/reports/${reportId}/custom-pdf`;
}

export function getExtraAttachmentUrl(reportId: string, attachmentId: string): string {
  return `${BASE}/reports/${reportId}/extra-attachments/${encodeURIComponent(attachmentId)}`;
}

export interface ExcelPreview {
  sheets: { name: string; rows: string[][]; truncated: boolean }[];
}

/** An Excel attachment's cells for the in-page viewer (browsers can't show .xlsx themselves). */
export async function getExtraAttachmentPreview(reportId: string, attachmentId: string): Promise<ExcelPreview> {
  const res = await apiFetch(`/reports/${reportId}/extra-attachments/${encodeURIComponent(attachmentId)}/preview`);
  return handle<ExcelPreview>(res);
}

export async function generateEmailDraft(reportId: string): Promise<DraftGenerationResult> {
  const res = await apiFetch(`/reports/${reportId}/generate-email-draft`, { method: 'POST' });
  return handle<DraftGenerationResult>(res);
}

/**
 * "Regenerate report": rebuild the comparison, PDF (dated today) and email
 * draft from the run's current verified rows -- no file needed. Throws with
 * a plain-language message if the report is locked (sent / being sent).
 */
export async function regenerateReport(
  reportId: string,
  options: { confirmResend?: boolean } = {},
): Promise<
  | { outcome: 'DONE'; report: RankingReport; summary: ReportGenerationSummary }
  | { outcome: 'NEEDS_RESEND_CONFIRM'; resend: ResendInfo }
> {
  const res = await apiFetch(`/reports/${reportId}/regenerate-report`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirmResend: options.confirmResend === true }),
  });
  const body = await res.json().catch(() => ({}));
  if (res.status === 409 && body.code === 'RESEND_CONFIRMATION_REQUIRED') {
    return { outcome: 'NEEDS_RESEND_CONFIRM', resend: { sendCount: body.sendCount ?? 1, lastSentAt: body.lastSentAt ?? null } };
  }
  if (!res.ok) throw new Error(body.error ?? `Request failed with status ${res.status}`);
  return {
    outcome: 'DONE',
    report: body.report as RankingReport,
    summary: { regenerated: Boolean(body.regenerated), rowsChanged: body.rowsChanged ?? null, previousBaseline: body.previousBaseline ?? null },
  };
}

/** "Compare against": re-pin an unsent report to another of the client's baselines, then rebuild it. */
export async function changeReportBaseline(reportId: string, baselineId: string): Promise<ReportGenerationSummary> {
  const res = await apiFetch(`/reports/${reportId}/previous-baseline`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ baselineId }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `Request failed with status ${res.status}`);
  return { regenerated: Boolean(body.regenerated), rowsChanged: body.rowsChanged ?? null, previousBaseline: body.previousBaseline ?? null };
}

export async function regenerateEmailDraft(reportId: string): Promise<DraftGenerationResult> {
  const res = await apiFetch(`/reports/${reportId}/regenerate`, { method: 'POST' });
  return handle<DraftGenerationResult>(res);
}

export interface UpdateReportDraftInput {
  emailSubject?: string;
  emailBody?: string;
  emailBodyHtml?: string;
  resolvedRecipients?: string[];
  resolvedCc?: string[];
  resolvedClickupTaskUrl?: string | null;
  /** "none" sends only the extra attachments, without the report PDF. */
  attachmentSource?: 'generated' | 'custom' | 'none' | 'baseline';
}

export async function updateReportDraft(reportId: string, edits: UpdateReportDraftInput): Promise<RankingReport> {
  const res = await apiFetch(`/reports/${reportId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(edits),
  });
  return handle<RankingReport>(res);
}

export interface StorageUsage {
  /** The uploads disk; null if it can't be read (e.g. fresh local setup). */
  disk: { totalBytes: number; freeBytes: number } | null;
  usedByApp: Record<'reportPdfs' | 'extraPdfs' | 'domainReports' | 'uploadedExcels' | 'debugSnapshots' | 'other', number>;
  appTotalBytes: number;
}

/** Settings > Storage: how full the uploads disk is and what uses it. */
/** What the server really does -- "mock" = test mode, nothing is fetched/sent for real. */
export interface DeliveryMode {
  dataForSeo: 'live' | 'mock';
  email: 'live' | 'mock';
  comments: 'live' | 'mock';
}

export async function getDeliveryMode(): Promise<DeliveryMode> {
  return handle<DeliveryMode>(await apiFetch('/delivery-mode'));
}

export async function getStorageUsage(): Promise<StorageUsage> {
  return handle<StorageUsage>(await apiFetch('/storage'));
}

/** Extra PDFs (e.g. Google Analytics reports) sent together with the report PDF. Only while the report awaits approval. */
export async function uploadExtraAttachments(reportId: string, files: File[]): Promise<RankingReport> {
  const formData = new FormData();
  for (const file of files) formData.append('files', file);
  const res = await apiFetch(`/reports/${reportId}/extra-attachments`, { method: 'POST', body: formData });
  return handle<RankingReport>(res);
}

export async function removeExtraAttachment(reportId: string, attachmentId: string): Promise<RankingReport> {
  const res = await apiFetch(`/reports/${reportId}/extra-attachments/${encodeURIComponent(attachmentId)}`, { method: 'DELETE' });
  return handle<RankingReport>(res);
}

/** Switches the draft to the Regular or Google Analytics template (replaces the body; subject/recipients kept). */
export async function setEmailVariant(reportId: string, variant: EmailVariant): Promise<RankingReport> {
  const res = await apiFetch(`/reports/${reportId}/email-variant`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ variant }),
  });
  return handle<RankingReport>(res);
}

export interface ApproveAndSendResult {
  outcome: 'SENT' | 'NO_RECIPIENTS' | 'ALREADY_PROCESSED' | 'SEND_FAILED';
  messageId?: string;
  errorMessage?: string;
}

// approvedBy is no longer a request param -- the backend derives it from the
// authenticated session (req.authUser.email) so it can't be spoofed by
// whatever a request body happens to send.
// allowDuplicateSubject = "Send anyway": the user checked ClickUp after a
// same-subject block and confirmed this report wasn't sent yet.
export async function approveAndSendReport(reportId: string, { allowDuplicateSubject = false }: { allowDuplicateSubject?: boolean } = {}): Promise<ApproveAndSendResult> {
  const res = await apiFetch(`/reports/${reportId}/approve-and-send`, {
    method: 'POST',
    ...(allowDuplicateSubject ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ allowDuplicateSubject: true }) } : {}),
  });
  // Every outcome (SENT/NO_RECIPIENTS/ALREADY_PROCESSED/SEND_FAILED) is a
  // meaningful JSON body, not a generic failure -- read it directly instead
  // of the throw-on-!ok `handle` helper.
  return res.json();
}

export async function rejectReport(reportId: string): Promise<RankingReport> {
  const res = await apiFetch(`/reports/${reportId}/reject`, { method: 'POST' });
  return handle<RankingReport>(res);
}

/** Approved but not sent -> back to Pending approval, so files and the email can be changed again. */
export async function backToDraft(reportId: string): Promise<RankingReport> {
  const res = await apiFetch(`/reports/${reportId}/back-to-draft`, { method: 'POST' });
  return handle<RankingReport>(res);
}

// -- Notifications ----------------------------------------------------------

export async function getNotifications(workspaceId: string): Promise<NotificationsResponse> {
  const res = await apiFetch(`/notifications?workspaceId=${encodeURIComponent(workspaceId)}`);
  return handle<NotificationsResponse>(res);
}

export async function markNotificationsRead(workspaceId: string): Promise<void> {
  await apiFetch('/notifications/mark-read', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspaceId }),
  });
}

// -- Mark as sent manually -------------------------------------------------

/** Reads the report file that was actually sent to the client -- writes nothing. */
export async function previewSentReport(reportId: string, file: File): Promise<SentReportPreview> {
  const formData = new FormData();
  formData.append('file', file);
  const res = await apiFetch(`/reports/${reportId}/sent-manually/preview`, { method: 'POST', body: formData });
  return handle<SentReportPreview>(res);
}

/** Marks the report SENT (no email goes out) and saves the previewed rows as its baseline. */
export async function markReportSentManually(reportId: string, preview: SentReportPreview, sentAt: string): Promise<{ outcome: 'SENT'; baselineId: string }> {
  const res = await apiFetch(`/reports/${reportId}/sent-manually`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sourceFilename: preview.sourceFilename,
      sourceType: preview.sourceType,
      baselineDate: preview.baselineDate,
      sentAt,
      rows: preview.rows,
    }),
  });
  return handle<{ outcome: 'SENT'; baselineId: string }>(res);
}

// -- Previous-ranking baselines ---------------------------------------------

/** Parses the file and returns the extraction preview -- writes nothing to the DB. */
export async function previewBaseline(clientId: string, file: File): Promise<BaselinePreview> {
  const formData = new FormData();
  formData.append('file', file);
  const res = await apiFetch(`/clients/${clientId}/baselines/preview`, { method: 'POST', body: formData });
  return handle<BaselinePreview>(res);
}

/** Persists exactly the (possibly user-reviewed) preview data -- never re-parses the file. */
export async function confirmBaseline(clientId: string, preview: BaselinePreview): Promise<BaselineRecord> {
  const res = await apiFetch(`/clients/${clientId}/baselines`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sourceFilename: preview.sourceFilename,
      sourceType: preview.sourceType,
      baselineDate: preview.baselineDate,
      rows: preview.rows,
    }),
  });
  return handle<BaselineRecord>(res);
}

export async function getBaselines(clientId: string): Promise<BaselineRecord[]> {
  const res = await apiFetch(`/clients/${clientId}/baselines`);
  return handle<BaselineRecord[]>(res);
}

// -- Compare Reports (standalone tab -- nothing is saved) -------------------

export interface ComparedRow {
  keyword: string;
  rankValue: number | null;
  rankDisplay: string | null;
  /** "Australia|google.com.au" */
  location: string;
}

export interface ComparedFile {
  fileName: string;
  sheetName: string;
  date: string;
  dateLabel: string;
  keywordCount: number;
  missingRankCount: number;
}

/** Result of comparing two uploaded rankings Excels -- sent back as-is to get the PDF. */
export interface ReportComparison {
  older: ComparedFile;
  newer: ComparedFile;
  clientName: string;
  clientDomain: string | null;
  currentRows: ComparedRow[];
  previousRows: ComparedRow[];
  warnings: string[];
  summary: { matched: number; onlyInNewer: number; onlyInOlder: number; improved: number; declined: number; unchanged: number };
}

/** Upload two rankings Excels with the date each was checked ("2026-09-30"); the later date is the current one. */
export async function compareReports(file1: File, date1: string, file2: File, date2: string): Promise<ReportComparison> {
  const formData = new FormData();
  formData.append('date1', date1);
  formData.append('date2', date2);
  formData.append('file1', file1);
  formData.append('file2', file2);
  const res = await apiFetch('/compare-reports/preview', { method: 'POST', body: formData });
  return handle<ReportComparison>(res);
}

/** Build the comparison PDF (same layout as the client reports). Returns the PDF and its download file name -- built here, since a cross-origin response hides Content-Disposition. */
export async function compareReportsPdf(comparison: ReportComparison, clientName: string, clientDomain: string): Promise<{ blob: Blob; fileName: string }> {
  const res = await apiFetch('/compare-reports/pdf', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clientName,
      clientDomain,
      olderDate: comparison.older.date,
      newerDate: comparison.newer.date,
      currentRows: comparison.currentRows,
      previousRows: comparison.previousRows,
    }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}) as { error?: string });
    throw new Error(body.error ?? `Request failed with status ${res.status}`);
  }
  const safeName = clientName.replace(/[\\/:*?"<>|]/g, '').trim() || 'Client';
  const fileName = `${safeName} - Keyword Ranking Report - ${comparison.older.dateLabel} - ${comparison.newer.dateLabel}.pdf`;
  return { blob: await res.blob(), fileName };
}

// -- Domain Intelligence ----------------------------------------------------

export type DomainSource = 'semrush' | 'ubersuggest' | 'ahrefs';
export type DomainReportMode = 'combined' | 'individual' | 'both';
// READY (2026-11-27): made, waiting for the team to check the files and press Post to ClickUp.
export type DomainReportStatus = 'GENERATING' | 'READY' | 'GENERATED' | 'POSTING' | 'POSTED' | 'POST_FAILED' | 'NOT_POSTED' | 'FAILED';

/** "Fetch from Ahrefs" -- runs in the background; when done its file is used like an upload. */
export interface DomainFetchJob {
  id: string;
  source: DomainSource;
  clientId: string;
  websiteUrl: string;
  location: string | null;
  state: 'queued' | 'fetching' | 'done' | 'failed';
  step?: string;
  keywords?: number;
  fileName?: string;
  error?: string;
  code?: string;
  createdAt: string;
  updatedAt: string;
}

export interface DomainFetchStatus {
  /** Tools the server can fetch by itself, e.g. ['ahrefs']. */
  automatic: DomainSource[];
  live: boolean;
  /** "agent" = the office Chrome extension fetches; "playwright" = the server's own browser; "mock" = nothing real. */
  mode: 'agent' | 'playwright' | 'mock';
  sessionSaved: boolean;
  /** "agent" mode only: the extension asked for work in the last ~90s. */
  agentOnline: boolean | null;
  agentLastSeenAt: number | null;
  /** Set when the latest Ahrefs fetch needs a person to sign in to Flikover again. */
  loginProblem: { code: string; error: string; at: string } | null;
}

export interface DomainReport {
  id: string;
  clientId: string;
  websiteUrl: string;
  location: string | null;
  sources: DomainSource[];
  reportMode: DomainReportMode;
  summary: {
    sources?: Partial<Record<DomainSource, { keywords: number; duplicatesRemoved: number }>>;
    intents?: Record<'Informational' | 'Navigational' | 'Commercial' | 'Transactional', number>;
    intentFromSource?: number;
    intentByPattern?: number;
    intentByAi?: number;
    intentUnresolved?: number;
    competitors?: { domain: string; keywords: number }[];
    /** The files were removed 10 days after posting -- they're in the ClickUp comment. */
    filesExpired?: boolean;
    /** "Posted" while the server was in test mode -- nothing reached ClickUp. */
    mockPosted?: boolean;
    /** A run where only audits were picked: no keyword data. */
    auditsOnly?: boolean;
  };
  /** editedBy/editedAt: the team uploaded a changed copy of this file (2026-11-27). */
  files: { name: string; editedBy?: string | null; editedAt?: string | null }[];
  createdBy: string | null;
  status: DomainReportStatus;
  clickupTaskId: string | null;
  error: string | null;
  postedAt: string | null;
  createdAt: string;
}

export async function getDomainFetchStatus(): Promise<DomainFetchStatus> {
  const res = await apiFetch('/domain-intel/fetch-status');
  return handle<DomainFetchStatus>(res);
}

export async function startDomainFetch(input: { source: DomainSource; clientId: string; websiteUrl: string; location: string }): Promise<DomainFetchJob> {
  const res = await apiFetch('/domain-intel/fetches', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  return handle<DomainFetchJob>(res);
}

export async function getDomainFetch(id: string): Promise<DomainFetchJob> {
  const res = await apiFetch(`/domain-intel/fetches/${id}`);
  return handle<DomainFetchJob>(res);
}

/** Stop buttons: the job ends as "Stopped by <you>" and the office Chrome agent quits within seconds. */
export async function cancelDomainFetch(id: string): Promise<DomainFetchJob> {
  const res = await apiFetch(`/domain-intel/fetches/${id}/cancel`, { method: 'POST' });
  return handle<DomainFetchJob>(res);
}

/** Upload the tool exports; the report is generated right away and posted to ClickUp in the background. */
export async function createDomainReport(input: {
  clientId: string;
  websiteUrl: string;
  location: string;
  reportMode: DomainReportMode;
  files: Partial<Record<DomainSource, File>>;
  /** Finished "Fetch from …" jobs to use instead of an upload. */
  fetched?: Partial<Record<DomainSource, string>>;
  /** Finished Semrush fetches of up to 3 competitors -> the side-by-side Competitors sheet. */
  competitorFetches?: string[];
}): Promise<DomainReport> {
  const formData = new FormData();
  formData.append('clientId', input.clientId);
  formData.append('websiteUrl', input.websiteUrl);
  formData.append('location', input.location);
  formData.append('reportMode', input.reportMode);
  for (const [source, file] of Object.entries(input.files)) if (file) formData.append(source, file);
  for (const [source, id] of Object.entries(input.fetched ?? {})) if (id) formData.append(`fetched_${source}`, id);
  if (input.competitorFetches?.length) formData.append('competitor_fetches', input.competitorFetches.join(','));
  const res = await apiFetch('/domain-intel/reports', { method: 'POST', body: formData });
  return handle<DomainReport>(res);
}

/** Semrush's "Main Organic Competitors" for the client's site, found by the office Chrome agent. */
export interface DomainCompetitorSearch {
  id: string;
  clientId: string;
  websiteUrl: string;
  state: 'queued' | 'running' | 'done' | 'failed';
  step?: string;
  competitors?: { domain: string; commonKeywords: number | null; totalKeywords: number | null }[];
  error?: string;
}

export async function startCompetitorSearch(input: { clientId: string; websiteUrl: string; location: string }): Promise<DomainCompetitorSearch> {
  const res = await apiFetch('/domain-intel/competitors', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  return handle<DomainCompetitorSearch>(res);
}

export async function getCompetitorSearch(id: string): Promise<DomainCompetitorSearch> {
  const res = await apiFetch(`/domain-intel/competitors/${id}`);
  return handle<DomainCompetitorSearch>(res);
}

/** Deletes a Domain Intelligence report and its files, for good. */
export async function deleteDomainReport(reportId: string): Promise<void> {
  const res = await apiFetch(`/domain-intel/reports/${reportId}`, { method: 'DELETE' });
  await handle<{ ok: boolean }>(res);
}

export async function retryDomainReportPost(reportId: string): Promise<void> {
  const res = await apiFetch(`/domain-intel/reports/${reportId}/post`, { method: 'POST' });
  await handle<{ ok: boolean }>(res);
}

export async function downloadDomainReportFile(reportId: string, index: number): Promise<Blob> {
  const res = await apiFetch(`/domain-intel/reports/${reportId}/files/${index}`);
  if (!res.ok) throw new Error(`Download failed (${res.status})`);
  return res.blob();
}

/** An Excel file's sheets as text tables, for the on-screen Preview (2026-11-27). */
export interface WorkbookPreview {
  sheets: { name: string; rows: string[][]; totalRows: number; truncated: boolean }[];
}

export async function previewDomainReportFile(reportId: string, index: number): Promise<WorkbookPreview> {
  return handle<WorkbookPreview>(await apiFetch(`/domain-intel/reports/${reportId}/files/${index}/preview`));
}

/** A PDF report file, to open in a new browser tab. */
export async function openDomainReportPdf(reportId: string, index: number): Promise<Blob> {
  const res = await apiFetch(`/domain-intel/reports/${reportId}/files/${index}?inline=1`);
  if (!res.ok) throw new Error(`Couldn't open the file (${res.status})`);
  return new Blob([await res.blob()], { type: 'application/pdf' });
}

/** The team's changed copy of one of the report's files -- it replaces the file before it's posted. */
export async function replaceDomainReportFile(reportId: string, index: number, file: File): Promise<DomainReport> {
  const formData = new FormData();
  formData.append('file', file);
  return handle<DomainReport>(await apiFetch(`/domain-intel/reports/${reportId}/files/${index}`, { method: 'POST', body: formData }));
}

/** Semrush Site Audit / WooRank (made by the office Chrome agent) and the AI SEO Audit (Gemini). */
export type DomainAuditKind = 'siteaudit' | 'woorank' | 'aiaudit';

export interface DomainAuditJob {
  id: string;
  kind: DomainAuditKind;
  clientId: string;
  websiteUrl: string;
  state: 'queued' | 'running' | 'done' | 'failed';
  step?: string;
  fileName?: string;
  sizeBytes?: number;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export async function startDomainAudit(input: { kind: DomainAuditKind; clientId: string; websiteUrl: string }): Promise<DomainAuditJob> {
  const res = await apiFetch('/domain-intel/audits', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  return handle<DomainAuditJob>(res);
}

export async function getDomainAudit(id: string): Promise<DomainAuditJob> {
  const res = await apiFetch(`/domain-intel/audits/${id}`);
  return handle<DomainAuditJob>(res);
}

export async function cancelDomainAudit(id: string): Promise<DomainAuditJob> {
  const res = await apiFetch(`/domain-intel/audits/${id}/cancel`, { method: 'POST' });
  return handle<DomainAuditJob>(res);
}

/** The client's newest audit of each kind (any state). */
export async function getLatestDomainAudits(clientId: string): Promise<Partial<Record<DomainAuditKind, DomainAuditJob>>> {
  const res = await apiFetch(`/domain-intel/audits?clientId=${encodeURIComponent(clientId)}`);
  return handle<Partial<Record<DomainAuditKind, DomainAuditJob>>>(res);
}

export async function downloadDomainAuditFile(id: string): Promise<Blob> {
  const res = await apiFetch(`/domain-intel/audits/${id}/file`);
  if (!res.ok) throw new Error(`Download failed (${res.status})`);
  return res.blob();
}

/** "Run all 5 reports" -- runs on the server; the page follows its progress. */
export type DomainBundlePart = 'keywords' | 'gap' | 'siteaudit' | 'woorank' | 'aiaudit' | 'post';
/** The 5 reports a run can make -- the team ticks which ones. */
export type DomainBundleReport = Exclude<DomainBundlePart, 'post'>;
export const DOMAIN_BUNDLE_REPORTS: DomainBundleReport[] = ['keywords', 'gap', 'siteaudit', 'woorank', 'aiaudit'];

export interface DomainBundle {
  id: string;
  clientId: string;
  clientName: string;
  websiteUrl: string;
  /** Missing on runs started before 2026-10-28. */
  location?: string | null;
  clickupTaskId?: string | null;
  state: 'running' | 'done' | 'attention';
  parts: Record<DomainBundlePart, { state: 'waiting' | 'running' | 'done' | 'failed' | 'skipped'; step?: string; error?: string }>;
  /** The reports ticked for this run (missing on runs made before 2026-10-27 = all 5). */
  selected?: DomainBundleReport[];
  competitors: string[];
  auditIds: Partial<Record<DomainAuditKind, string>>;
  attachedAudits: DomainAuditKind[];
  reportId?: string;
  createdAt: string;
  updatedAt: string;
}

export async function startDomainBundle(input: {
  clientId: string;
  websiteUrl: string;
  location: string;
  sources: DomainSource[];
  /** Typed by the team, or "auto" = Semrush's top 3. */
  competitors: string[] | 'auto';
  reportMode: DomainReportMode;
  /** Which reports to make (all 5 when omitted). */
  reports?: DomainBundleReport[];
}): Promise<DomainBundle> {
  const res = await apiFetch('/domain-intel/bundles', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  return handle<DomainBundle>(res);
}

/** Post a finished run: adds audits retried since (Audits section), then one ClickUp comment. */
export async function postDomainBundle(id: string): Promise<DomainBundle> {
  const res = await apiFetch(`/domain-intel/bundles/${id}/post`, { method: 'POST' });
  return handle<DomainBundle>(res);
}

/** Stops a whole run: what's running ends as "Stopped by <you>", nothing more starts, nothing is posted. */
export async function cancelDomainBundle(id: string): Promise<DomainBundle> {
  const res = await apiFetch(`/domain-intel/bundles/${id}/cancel`, { method: 'POST' });
  return handle<DomainBundle>(res);
}

export async function getDomainBundle(id: string): Promise<DomainBundle> {
  const res = await apiFetch(`/domain-intel/bundles/${id}`);
  return handle<DomainBundle>(res);
}

/** The run this person started in the workspace that's still going (or just finished), or null. */
export async function getMyDomainBundle(workspaceId: string): Promise<DomainBundle | null> {
  const res = await apiFetch(`/domain-intel/bundles/mine?workspaceId=${encodeURIComponent(workspaceId)}`);
  return handle<DomainBundle | null>(res);
}

/** The Domain Intelligence client behind the page's typed name (made the first time, reused after). */
export interface DomainClient {
  id: string;
  name: string;
  domain: string | null;
  domainReportTaskId: string | null;
}

export async function resolveDomainClient(input: { workspaceId: string; name: string; websiteUrl: string; clickupTask: string }): Promise<DomainClient> {
  const res = await apiFetch('/domain-intel/clients', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  return handle<DomainClient>(res);
}

/** A history row: the report plus its client's name and current ClickUp task (for "Post to ClickUp again"). */
export type DomainHistoryReport = DomainReport & { clientName: string; clientTaskId: string | null };

/** Every Domain Intelligence report in the workspace, newest first. */
export async function getDomainHistory(workspaceId: string): Promise<DomainHistoryReport[]> {
  const res = await apiFetch(`/domain-intel/history?workspaceId=${encodeURIComponent(workspaceId)}`);
  return handle<DomainHistoryReport[]>(res);
}

// -- Welcome Onboard emails (CS workspace, 2026-12-04) -------------------------------------------

const jsonInit = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

export async function getWelcomeEmails(): Promise<WelcomeEmailRecord[]> {
  return handle<WelcomeEmailRecord[]>(await apiFetch('/welcome'));
}
export async function createWelcomeEmail(input: WelcomeInput): Promise<WelcomeEmailRecord> {
  return handle<WelcomeEmailRecord>(await apiFetch('/welcome', jsonInit('POST', input)));
}
export async function updateWelcomeEmail(id: string, input: WelcomeInput): Promise<WelcomeEmailRecord> {
  return handle<WelcomeEmailRecord>(await apiFetch(`/welcome/${id}`, jsonInit('PATCH', input)));
}
/** Empty subject/body = back to the template's wording. */
export async function editWelcomeDraft(id: string, subject: string, body: string): Promise<WelcomeEmailRecord> {
  return handle<WelcomeEmailRecord>(await apiFetch(`/welcome/${id}/draft`, jsonInit('PUT', { subject, body })));
}
export async function uploadWelcomeSow(id: string, file: File): Promise<WelcomeEmailRecord> {
  const formData = new FormData();
  formData.append('file', file);
  return handle<WelcomeEmailRecord>(await apiFetch(`/welcome/${id}/sow`, { method: 'POST', body: formData }));
}
export function getWelcomeSowUrl(id: string): string {
  return `${BASE}/welcome/${id}/sow`;
}
export async function approveWelcomeEmail(id: string, resend = false): Promise<WelcomeEmailRecord> {
  return handle<WelcomeEmailRecord>(await apiFetch(`/welcome/${id}/${resend ? 'resend' : 'approve'}`, { method: 'POST' }));
}
export async function deleteWelcomeEmail(id: string): Promise<void> {
  const res = await apiFetch(`/welcome/${id}`, { method: 'DELETE' });
  if (!res.ok) await handle(res);
}
export async function getWelcomeTemplate(): Promise<WelcomeTemplate> {
  return handle<WelcomeTemplate>(await apiFetch('/welcome/template'));
}
export async function saveWelcomeTemplate(subject: string, body: string): Promise<WelcomeTemplate> {
  return handle<WelcomeTemplate>(await apiFetch('/welcome/template', jsonInit('PUT', { subject, body })));
}
