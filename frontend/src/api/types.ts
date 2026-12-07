export type RunStatus = 'UPLOADED' | 'QUEUED' | 'PROCESSING' | 'COMPLETED' | 'COMPLETED_WITH_ERRORS' | 'CANCELLED';
export type RowStatus = 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'ERROR_RETRY' | 'FAILED';

export interface ClientRecord {
  id: string;
  name: string;
  isActive: boolean;
  createdAt: string;
  // Only present when fetched via getClientsForManagement (includeInactive)
  // -- the plain dropdown-backing getClients() response omits these.
  workspaceId?: string | null;
  notes?: string | null;
  archivedAt?: string | null;
  domain?: string | null;
  clickupTaskId?: string | null;
  clickupTaskUrl?: string | null;
  // Domain Intelligence reports are posted to this task -- separate from the ranking reports' task.
  domainReportTaskId?: string | null;
  // The client's default email To/Cc, auto-populated into every new
  // report's email draft (still editable per-report afterward). Empty
  // array (not null/undefined) when the client has no config yet.
  recipients?: string[];
  cc?: string[];
  // Most recent uploaded previous-rank baseline, if any -- only present via
  // getClientsForManagement, same as the fields above.
  latestBaseline?: { baselineDate: string; uploadedAt: string } | null;
  /** Gets the consolidated Excel (every past date as a column) instead of the 2-date PDF. */
  consolidatedReport?: boolean;
  /** 2026-11-23: someone confirmed which report this client gets (always true for consolidated clients). */
  reportTypeConfirmed?: boolean;
}

/** Which report a client gets: the 2-date PDF, the consolidated Excel, or nobody has said yet. */
export type ReportType = 'normal' | 'consolidated' | 'unconfirmed';

export function clientReportType(client: Pick<ClientRecord, 'consolidatedReport' | 'reportTypeConfirmed'>): ReportType {
  if (client.consolidatedReport) return 'consolidated';
  return client.reportTypeConfirmed ? 'normal' : 'unconfirmed';
}

/** The client's consolidated-report switch and saved history (its last consolidated Excel). */
export interface ConsolidatedSettings {
  enabled: boolean;
  reportType: ReportType;
  history: {
    filename: string;
    newestDate: string;
    dateColumns: number;
    keywordCount: number;
    /** "upload" = uploaded by the team, "sent" = the last one sent from the dashboard. */
    source: string;
    reportId: string | null;
    updatedBy: string | null;
    updatedAt: string;
  } | null;
}

/** What a report's consolidated Excel would contain -- or why it can't be built yet. */
export type ReportConsolidatedInfo =
  | { enabled: false }
  | { enabled: true; ready: false; error: string }
  | { enabled: true; ready: true; filename: string; newColumnLabel: string; dateColumns: number; keywordCount: number; added: string[]; dropped: string[] };

/** "Baseline Report" (2026-11-10): what a new client's Baseline Excel would contain and what's still missing. */
/** The client copy of the Baseline Report, cell by cell (the on-screen preview). */
export interface BaselineClientPreview {
  domain: string;
  dateLabel: string;
  letter: string;
  headers: string[];
  rows: (string | number)[][];
}

export type ReportBaselineInfo =
  | { ready: false; error: string; googleAdsAvailable: boolean }
  | {
      ready: true;
      filename: string;
      keywordCount: number;
      dateLabel: string;
      country: string | null;
      missingVolumes: string[];
      merged: { keyword: string; usedFiguresOf: string }[];
      missingSerp: string[];
      metricsSource: string | null;
      googleAdsAvailable: boolean;
      saved?: number;
      clientPreview: BaselineClientPreview;
    };

export interface CreateClientInput {
  workspaceId: string;
  name: string;
  domain?: string;
  clickupTaskId?: string;
  clickupTaskUrl?: string;
  notes?: string;
  recipients?: string[];
  cc?: string[];
  domainReportTaskId?: string;
}

export interface UpdateClientInput {
  name?: string;
  notes?: string;
  domain?: string;
  clickupTaskId?: string;
  clickupTaskUrl?: string;
  recipients?: string[];
  cc?: string[];
  domainReportTaskId?: string;
}

export interface WorkspaceRecord {
  id: string;
  slug: string;
  name: string;
}

export interface UserRecord {
  id: string;
  email: string;
  name: string | null;
  role: string;
}

export interface SessionInfo {
  user: UserRecord;
  workspaces: WorkspaceRecord[];
}

export interface RankingRun {
  id: string;
  clientId: string;
  // The run's OWN client -- present on GET /runs/:id (which includes it),
  // absent on GET /runs?clientId= (list already scoped to one known
  // client, so it's redundant per-row there). Optional, not required, to
  // honestly reflect that. Wherever shown, must be used instead of the
  // currently-active client from ClientContext, which can differ if the
  // user switches clients while still viewing this run.
  client?: { name: string };
  sourceFilename: string;
  status: RunStatus;
  totalRows: number;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  // Run queue (2026-11-23)
  queuedAt?: string | null;
  urgent?: boolean;
  urgentReason?: string | null;
  urgentBy?: string | null;
  /** On start/urgent responses: 1 = next to start; null when it's already checking. */
  queuePosition?: number | null;
}

// -- Client view + portfolio (2026-11-23) --------------------------------------

export interface RankBuckets {
  total: number;
  top3: number;
  top10: number;
  top100: number;
}

/** "baseline" = verified ranks from a sent/imported report; "run" = latest check, not verified yet. */
export type HistoryKind = 'baseline' | 'run';

export interface Movement {
  improved: number;
  declined: number;
  unchanged: number;
}

export interface ClientInsights {
  client: {
    id: string;
    name: string;
    domain: string | null;
    isActive: boolean;
    archivedAt: string | null;
    notes: string | null;
    reportType: ReportType;
  };
  trend: (RankBuckets & { kind: HistoryKind; id: string; date: string })[];
  latest: (RankBuckets & { kind: HistoryKind; id: string; date: string }) | null;
  previous: (RankBuckets & { kind: HistoryKind; id: string; date: string }) | null;
  movement: Movement | null;
  points: { kind: HistoryKind; id: string; date: string }[];
  keywords: { keyword: string; ranks: (number | null)[]; inPoint: boolean[]; latest: number | null; previous: number | null; hadPrevious: boolean }[];
  reports: { id: string; status: string; reportDate: string | null; createdAt: string; runId: string; attachment: string; sentAt: string | null; sentManually: boolean; sentBy: string | null }[];
  baselines: { id: string; baselineDate: string; uploadedAt: string; sourceFilename: string; sourceType: string; fromRun: boolean; keywords: number }[];
  openRun: { id: string; status: RunStatus; createdAt: string; totalRows: number } | null;
  nextSlot: { id: string; startsAt: string; durationMinutes: number } | null;
  lastSent: { sentAt: string; reportId: string; manual: boolean } | null;
}

export interface PortfolioClient {
  clientId: string;
  name: string;
  domain: string | null;
  reportType: ReportType;
  lastRunAt: string | null;
  lastRunId: string | null;
  latestKind: HistoryKind | null;
  latestDate: string | null;
  latest: RankBuckets | null;
  previous: RankBuckets | null;
  movement: Movement | null;
  runningNow: 'QUEUED' | 'PROCESSING' | null;
  lastSentAt: string | null;
  daysSinceSent: number | null;
  reportDue: boolean;
  nextSlotAt: string | null;
}

export interface Portfolio {
  clients: PortfolioClient[];
  reportDueDays: number;
}

/** A team's booked run slot (2026-11-23). The other team's slots come without clients/notes. */
export interface RunSlot {
  id: string;
  workspaceId: string;
  workspaceName: string;
  own: boolean;
  startsAt: string;
  durationMinutes: number;
  repeatDays: number | null;
  state: 'upcoming' | 'open' | 'started' | 'missed';
  allClients: boolean;
  clients: { id: string; name: string }[] | null;
  clientCount: number | null;
  note: string | null;
  createdBy: string | null;
  startedAt: string | null;
  startedBy: string | null;
  lastResult: RunSlotStartResult | null;
}

export interface RunSlotStartResult {
  queued: { clientId: string; clientName: string; runId: string; reused: boolean; keywords: number }[];
  skipped: { clientId: string; clientName: string; reason: string }[];
}

export interface RunSlotClash {
  slotId: string;
  workspaceName: string;
  startsAt: string;
  durationMinutes: number;
}

/** The shared run queue: checking first, then waiting in order (backend worker/runQueue.ts). */
export interface RunQueueEntry {
  runId: string;
  status: 'PROCESSING' | 'QUEUED';
  position: number | null;
  workspaceId: string | null;
  workspaceName: string | null;
  clientId: string;
  /** null = the other team's run. */
  clientName: string | null;
  urgent: boolean;
  urgentReason: string | null;
  urgentBy: string | null;
  queuedAt: string | null;
  startedAt: string | null;
  totalRows: number;
  doneRows: number;
}

export interface RunQueue {
  /** Runs checked at the same time; 0 = no limit. */
  concurrency: number;
  entries: RunQueueEntry[];
}

export interface OverviewRecentRun {
  id: string;
  clientName: string;
  sourceFilename: string;
  status: RunStatus;
  totalRows: number;
  createdAt: string;
  completedAt: string | null;
}

export interface OverviewData {
  totalClients: number;
  totalRuns: number;
  totalSuccessfulRuns: number;
  totalKeywordsTracked: number;
  top3Count: number;
  top10Count: number;
  notIn100Count: number;
  averageRank: number | null;
  rankingMovements: { improved: number; declined: number; unchanged: number };
  dailyMovements: { date: string; improved: number; declined: number; unchanged: number }[];
  recentRuns: OverviewRecentRun[];
}

export interface RunRow {
  id: string;
  sourceRowNumber: number;
  keyword: string;
  locationName: string;
  languageName: string;
  status: RowStatus;
  rankDisplay: string | null;
  rankingUrl: string | null;
  /** Poisoned-page check: "suspect" = the results page didn't look like this keyword's usual page, rank unconfirmed.
   *  Sharp-drop re-check (recheck_*, Serper): asked again 15s later, better answer kept; keptRank null = still not seen. */
  serpCheck?: { status: string; share: number | null; retried: boolean; previousRank?: number | null; firstRank?: number | null; secondRank?: number | null; keptRank?: number | null } | null;
}

export interface ValidateRunFileResult {
  insertedRowCount: number;
  /** Rows whose Status is already "Completed" (with a rank) -- they are NOT checked again. */
  alreadyRankedCount?: number;
  rowErrorCount: number;
  rowErrors: RowError[];
  detectedColumns: string[];
  fileSizeBytes: number;
}

export interface RunProgress {
  runStatus: RunStatus;
  total: number;
  pending: number;
  processing: number;
  completed: number;
  errorRetry: number;
  failed: number;
  /** "standard" = checked through DataForSEO's queue (backend dataforseo/engine.ts). */
  engine?: 'live' | 'standard';
  /** Standard runs: searches sent and waiting in DataForSEO's queue (always 0 for Live). */
  waitingAtDataForSeo?: number;
  /** Waiting in the run queue: 1 = next to start. */
  queuePosition?: number | null;
  urgent?: boolean;
}

export interface RowError {
  sourceRowNumber: number;
  reason: string;
}

export interface CreateRunResult {
  run: RankingRun;
  insertedRowCount: number;
  rowErrors: RowError[];
}

export type ReportStatus =
  | 'PENDING_ANALYSIS'
  | 'ANALYSIS_FAILED'
  | 'ANALYSIS_READY'
  | 'REPORT_READY'
  | 'EMAIL_DRAFT_FAILED'
  | 'EMAIL_DRAFTED'
  | 'PENDING_APPROVAL'
  | 'APPROVED'
  | 'SENDING'
  | 'REJECTED'
  | 'SENT';

// Mirrors backend/reporting/computeRunAnalytics.ts's RunAnalytics exactly --
// pure backend output, never touched by Claude.
export interface RunAnalyticsTotals {
  totalKeywords: number;
  averageRank: number | null;
  top3Count: number;
  top10Count: number;
  notIn100Count: number;
}

export interface KeywordMovement {
  keyword: string;
  rowUid: string;
  previousRank: number | null;
  currentRank: number | null;
  delta: number | null;
}

export interface NewlyTrackedKeyword {
  keyword: string;
  rowUid: string;
  currentRank: number | null;
  /** No current rank at all (the check failed / never finished) -- not "Not in 100". */
  noData?: boolean;
}

export interface RunAnalytics {
  runId: string;
  previousRunId: string | null;
  totals: RunAnalyticsTotals;
  movements: {
    improved: KeywordMovement[];
    declined: KeywordMovement[];
    unchanged: KeywordMovement[];
    newlyTracked: NewlyTrackedKeyword[];
    /** Keywords with no rank data on one side -- no movement claimed. Missing on reports built before 2026-10-27. */
    noData?: KeywordMovement[];
  };
}

// Legacy shape for RankingReport.analysisJson -- this app has no AI analysis
// step anymore, so every report's analysisJson is permanently null going
// forward. Kept only so the type still matches what the backend can return
// for historical rows from before this was removed.
export interface AnalystOutput {
  overallNarrative: string;
  keyInsights: string[];
  notableWins: { keyword: string; note: string }[];
  notableLosses: { keyword: string; note: string }[];
  recommendedFocusAreas: string[];
}

export interface ExtraAttachment {
  id: string;
  filename: string;
  size: number;
  uploadedAt: string;
}

/** "regular" = the standard ranking-report email; "ga" = also mentions the attached Google Analytics reports. */
export type EmailVariant = 'regular' | 'ga';

export interface RankingReport {
  id: string;
  runId: string;
  previousRunId: string | null;
  previousBaselineId: string | null;
  /** Only populated by GET /reports/:id (the detail fetch) -- name/date of the saved baseline this report was compared against, when previousBaselineId is set. */
  previousBaseline?: { id: string; sourceFilename: string; baselineDate: string } | null;
  clientId: string;
  /** Only populated by GET /reports/:id. */
  client?: { name: string; consolidatedReport?: boolean };
  status: ReportStatus;
  analyticsJson: RunAnalytics | null;
  analysisJson: AnalystOutput | null;
  reportHtml: string | null;
  clientPdfPath: string | null;
  /** "generated" | "custom" -- which PDF approveAndSendReport actually attaches. Switching this never deletes/replaces clientPdfPath or customPdfPath. */
  attachmentSource: string;
  customPdfPath: string | null;
  /** Original uploaded filename -- shown in the UI and used as the attachment's display name when sending, since customPdfPath itself is a generated on-disk name. */
  customPdfFilename: string | null;
  /** Extra PDFs sent TOGETHER WITH the report PDF (e.g. Google Analytics reports), in upload order. */
  extraAttachments: ExtraAttachment[];
  /** Which email template the draft uses. */
  emailVariant: EmailVariant;
  emailSubject: string | null;
  emailBody: string | null;
  emailBodyHtml: string | null;
  resolvedRecipients: string[] | null;
  resolvedCc: string[] | null;
  resolvedClickupTaskUrl: string | null;
  lastErrorMessage: string | null;
  /** The day the PDF was last (re)built -- its current-column date, also used for the email's end date. Null on older reports. */
  reportDate: string | null;
  /** Send history, newest first -- only populated by GET /reports/:id. A corrected report can be sent more than once. */
  /** manual: marked "sent manually" -- no email went out from the dashboard; sourceFilename is the file the client actually got. */
  sends?: { id: string; sentAt: string; sentBy: string | null; subject: string | null; manual?: boolean; sourceFilename?: string | null }[];
  approvedBy: string | null;
  approvedAt: string | null;
  sentAt: string | null;
  /** null = not applicable/unknown (sent before this existed, or a sender with no audit-comment step). false = the email genuinely sent, but the follow-up ClickUp audit-trail comment failed -- never means the send itself failed. */
  auditCommentPosted: boolean | null;
  createdAt: string;
  updatedAt: string;
}

export interface RankingReportListItem extends RankingReport {
  run: Pick<RankingRun, 'id' | 'sourceFilename' | 'createdAt'>;
}

export type NotificationType = 'RUN_COMPLETED' | 'RUN_COMPLETED_WITH_ERRORS' | 'REPORT_SENT' | 'REPORT_SEND_FAILED' | 'REPORT_TYPE_UNCONFIRMED' | 'RUN_MADE_URGENT' | 'RUN_SLOT_DUE';

export interface NotificationRecord {
  id: string;
  workspaceId: string;
  type: NotificationType;
  message: string;
  clientId: string | null;
  runId: string | null;
  reportId: string | null;
  read: boolean;
  createdAt: string;
}

export interface NotificationsResponse {
  notifications: NotificationRecord[];
  unreadCount: number;
}

export type BaselineSourceType = 'EXCEL' | 'PDF';

export interface BaselinePreviewRow {
  keyword: string;
  rankValue: number | null;
  rankDisplay: string | null;
}

export interface BaselinePreview {
  detectedDates: { label: string; isoDate: string }[];
  baselineDate: string;
  baselineDateLabel: string;
  rows: BaselinePreviewRow[];
  sourceFilename: string;
  sourceType: BaselineSourceType;
}

/** The sent file's preview plus how many of the report's keywords it has (mark as sent manually). */
export interface SentReportPreview extends BaselinePreview {
  matchedKeywords: number;
  totalKeywords: number;
  /** Below this share of matching keywords the file is refused as the wrong report. */
  minMatch: number;
}

export interface BaselineRecord {
  id: string;
  sourceFilename: string;
  sourceType: BaselineSourceType;
  baselineDate: string;
  createdAt: string;
  rowCount: number;
}

// -- Welcome Onboard emails (CS workspace, 2026-12-04) -------------------------------------------

export type WelcomeStatus = 'INCOMPLETE' | 'PENDING_APPROVAL' | 'SENDING' | 'SENT';

export interface WelcomeEmailRecord {
  id: string;
  clientName: string;
  projectName: string | null;
  clickupTaskId: string | null;
  clickupTaskUrl: string | null;
  to: string[];
  cc: string[];
  scopeSummary: string | null;
  timeline: string | null;
  projectManager: string | null;
  pointOfContact: string | null;
  kickoffSlots: string[];
  sowFileName: string | null;
  subject: string | null;
  body: string | null;
  draftEditedBy: string | null;
  status: WelcomeStatus;
  missing: string[];
  approvedBy: string | null;
  approvedVia: string | null;
  sentAt: string | null;
  sentTo: string[];
  sentCc: string[];
  sendError: string | null;
  sendErrorAt: string | null;
  clientRepliedAt: string | null;
  clientReplyText: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WelcomeInput {
  clientName?: string;
  projectName?: string;
  clickupTask?: string;
  to?: string;
  cc?: string;
  scopeSummary?: string;
  timeline?: string;
  projectManager?: string;
  pointOfContact?: string;
  kickoffSlots?: string[];
}

export interface WelcomeTemplate {
  subject: string;
  body: string;
  updatedBy: string | null;
  updatedAt: string | null;
  isDefault: boolean;
  placeholders: string[];
}
