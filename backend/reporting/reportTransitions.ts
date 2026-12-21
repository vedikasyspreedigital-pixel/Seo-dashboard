import { prisma } from "../db/client.js";
import { ReportStatus, Prisma } from "@prisma/client";
import { InvalidReportTransitionError } from "./errors.js";

// PENDING_ANALYSIS ──▶ REPORT_READY ──▶ EMAIL_DRAFTED ──▶ PENDING_APPROVAL
//                              ▲                                  │        │
//                       EMAIL_DRAFT_FAILED                   APPROVED   REJECTED
//                              │  (retry)                         │
//                              └──▶ REPORT_READY                SENDING
//                                                                │      │
//                                                               SENT   APPROVED
//                                                                      (send
//                                                                       failed --
//                                                                       retry
//                                                                       stays
//                                                                       possible)
//
// ANALYSIS_FAILED/ANALYSIS_READY remain in the ReportStatus enum (dropping an
// enum value is a real migration with production-data risk), and
// markAnalysisReady/markAnalysisFailed/retryAnalysis below still work, but no
// route calls them: there is no AI/Claude step in this app, and never has
// been one it actually called in production. PENDING_ANALYSIS is simply the
// report's initial state; "Build Report" runs directly off the deterministic
// analyticsJson computed at report-creation time.
//
// The PENDING_APPROVAL -> REPORT_READY edge is an addition made specifically
// to support the "Regenerate" action on the approval screen -- the original
// diagram only drew APPROVED/REJECTED out of PENDING_APPROVAL. Everything
// else here is unchanged from that diagram.
//
// APPROVED -> SENDING -> SENT|APPROVED: SENDING is claimed atomically right
// before the real ClickUp send automation runs (see markSending below) --
// it exists solely so two concurrent approve-and-send calls can never both
// execute sendEmail() for the same report. A failed send reverts SENDING
// back to APPROVED (markSendFailed) so a legitimate retry stays possible;
// nothing can go directly from APPROVED to SENT anymore.
//
// Any non-rejected status except SENDING -> PENDING_ANALYSIS: "regenerate
// report" (a re-uploaded verified Excel, or the Regenerate button) rewinds
// the report to its initial state with fresh analytics, then the normal
// Build Report -> draft email -> PENDING_APPROVAL path runs again. SENT is
// included only for a correction the user explicitly confirmed will email
// the client again (processVerifiedExcelUpload.ts gates that). SENDING and
// REJECTED stay excluded: a report mid-send is never rewritten, and a
// rejected report stays final.
//
// Isolated from RunStatus/RowStatus -- this module never imports from
// backend/statemachine or backend/worker, and nothing there imports this.
export const REPORT_TRANSITIONS: Record<ReportStatus, ReportStatus[]> = {
  PENDING_ANALYSIS: [ReportStatus.ANALYSIS_READY, ReportStatus.ANALYSIS_FAILED, ReportStatus.REPORT_READY],
  ANALYSIS_FAILED: [ReportStatus.PENDING_ANALYSIS],
  ANALYSIS_READY: [ReportStatus.REPORT_READY, ReportStatus.PENDING_ANALYSIS],
  REPORT_READY: [ReportStatus.EMAIL_DRAFTED, ReportStatus.EMAIL_DRAFT_FAILED, ReportStatus.PENDING_ANALYSIS],
  EMAIL_DRAFT_FAILED: [ReportStatus.REPORT_READY, ReportStatus.PENDING_ANALYSIS],
  EMAIL_DRAFTED: [ReportStatus.PENDING_APPROVAL, ReportStatus.PENDING_ANALYSIS],
  PENDING_APPROVAL: [ReportStatus.APPROVED, ReportStatus.REJECTED, ReportStatus.REPORT_READY, ReportStatus.PENDING_ANALYSIS],
  APPROVED: [ReportStatus.SENDING, ReportStatus.PENDING_APPROVAL, ReportStatus.PENDING_ANALYSIS],
  SENDING: [ReportStatus.SENT, ReportStatus.APPROVED],
  REJECTED: [],
  SENT: [ReportStatus.PENDING_ANALYSIS],
};

export function isValidReportTransition(from: ReportStatus, to: ReportStatus): boolean {
  return REPORT_TRANSITIONS[from]?.includes(to) ?? false;
}

/**
 * Every transition below is a single conditional UPDATE (status must still
 * match one of `fromStatuses`), the same pattern used by the ranking row/run
 * state machine: two concurrent callers racing the same report can't both
 * "win" -- the loser matches zero rows and gets InvalidReportTransitionError.
 *
 * Exported so callers outside this file that need the SAME atomic
 * conditional-update guarantee (e.g. editReportDraft.ts's updateReportDraft,
 * which edits fields while requiring PENDING_APPROVAL without itself being a
 * status transition -- `data` here simply never includes `status`, so it's
 * left untouched) can reuse it instead of re-implementing a weaker
 * read-then-write check.
 */
export async function guardedUpdate(
  reportId: string,
  fromStatuses: ReportStatus[],
  data: Prisma.RankingReportUpdateManyMutationInput | Prisma.RankingReportUncheckedUpdateManyInput,
  action: string,
) {
  const { count } = await prisma.rankingReport.updateMany({
    where: { id: reportId, status: { in: fromStatuses } },
    data,
  });
  if (count === 0) throw new InvalidReportTransitionError(reportId, action);
  return prisma.rankingReport.findUniqueOrThrow({ where: { id: reportId } });
}

/**
 * PENDING_ANALYSIS -> ANALYSIS_READY. No route calls this anymore (there is
 * no AI/Claude step in this app -- "Build Report" runs directly off
 * PENDING_ANALYSIS's own analyticsJson, see markReportReady below), but the
 * transition itself, and ANALYSIS_READY -> REPORT_READY, stay valid and
 * exported: the test suite uses this as a setup helper to advance a report
 * partway through the state machine, and ANALYSIS_READY remains a legal
 * status for any historical report row already in it.
 */
export async function markAnalysisReady(
  reportId: string,
  { analyticsJson, analysisJson }: { analyticsJson: Prisma.InputJsonValue; analysisJson: Prisma.InputJsonValue },
) {
  return guardedUpdate(
    reportId,
    [ReportStatus.PENDING_ANALYSIS],
    { status: ReportStatus.ANALYSIS_READY, analyticsJson, analysisJson, lastErrorMessage: null },
    "mark analysis ready (PENDING_ANALYSIS -> ANALYSIS_READY)",
  );
}

/** PENDING_ANALYSIS -> ANALYSIS_FAILED. Same as markAnalysisReady above -- no live caller, kept for the state machine/tests. */
export async function markAnalysisFailed(reportId: string, { errorMessage }: { errorMessage: string }) {
  return guardedUpdate(
    reportId,
    [ReportStatus.PENDING_ANALYSIS],
    { status: ReportStatus.ANALYSIS_FAILED, lastErrorMessage: errorMessage },
    "mark analysis failed (PENDING_ANALYSIS -> ANALYSIS_FAILED)",
  );
}

/** ANALYSIS_FAILED -> PENDING_ANALYSIS. Same as markAnalysisReady above -- no live caller, kept for the state machine/tests. */
export async function retryAnalysis(reportId: string) {
  return guardedUpdate(
    reportId,
    [ReportStatus.ANALYSIS_FAILED],
    { status: ReportStatus.PENDING_ANALYSIS, lastErrorMessage: null },
    "retry analysis (ANALYSIS_FAILED -> PENDING_ANALYSIS)",
  );
}

/**
 * ANALYSIS_READY -> REPORT_READY, or PENDING_ANALYSIS -> REPORT_READY
 * directly (the "Build Report" step no longer requires the Claude Insights
 * step to have run first -- analyticsJson alone, already present at
 * PENDING_ANALYSIS, is everything the deterministic client PDF needs).
 * Deterministic -- not a Claude step, no failure state.
 *
 * Also callable from REPORT_READY itself: an idempotent self-transition
 * (status doesn't move) that lets Build Report be re-entered safely --
 * clicking it again after going Back, or a double-click/race, regenerates
 * the PDF in place instead of hitting an invalid-transition error. This is
 * NOT a new edge in the state graph (REPORT_READY never reaches back to an
 * earlier state); it's the same status before and after.
 */
export async function markReportReady(
  reportId: string,
  { reportHtml, clientPdfPath, reportDate }: { reportHtml?: string; clientPdfPath?: string; reportDate?: Date },
) {
  return guardedUpdate(
    reportId,
    [ReportStatus.ANALYSIS_READY, ReportStatus.PENDING_ANALYSIS, ReportStatus.REPORT_READY],
    {
      status: ReportStatus.REPORT_READY,
      ...(reportHtml !== undefined ? { reportHtml } : {}),
      ...(clientPdfPath !== undefined ? { clientPdfPath } : {}),
      ...(reportDate !== undefined ? { reportDate } : {}),
    },
    "mark report ready (ANALYSIS_READY|PENDING_ANALYSIS|REPORT_READY -> REPORT_READY)",
  );
}

/** REPORT_READY -> EMAIL_DRAFTED. */
export async function markEmailDrafted(
  reportId: string,
  {
    emailSubject,
    emailBody,
    emailBodyHtml,
    resolvedRecipients,
    resolvedCc,
    resolvedClickupTaskUrl,
  }: {
    emailSubject: string;
    emailBody: string;
    emailBodyHtml?: string | null;
    resolvedRecipients: Prisma.InputJsonValue;
    resolvedCc?: Prisma.InputJsonValue;
    resolvedClickupTaskUrl?: string | null;
  },
) {
  return guardedUpdate(
    reportId,
    [ReportStatus.REPORT_READY],
    {
      status: ReportStatus.EMAIL_DRAFTED,
      emailSubject,
      emailBody,
      emailBodyHtml: emailBodyHtml ?? null,
      resolvedRecipients,
      resolvedCc: resolvedCc ?? Prisma.DbNull,
      resolvedClickupTaskUrl: resolvedClickupTaskUrl ?? null,
      lastErrorMessage: null,
    },
    "mark email drafted (REPORT_READY -> EMAIL_DRAFTED)",
  );
}

/** REPORT_READY -> EMAIL_DRAFT_FAILED. */
export async function markEmailDraftFailed(reportId: string, { errorMessage }: { errorMessage: string }) {
  return guardedUpdate(
    reportId,
    [ReportStatus.REPORT_READY],
    { status: ReportStatus.EMAIL_DRAFT_FAILED, lastErrorMessage: errorMessage },
    "mark email draft failed (REPORT_READY -> EMAIL_DRAFT_FAILED)",
  );
}

/** EMAIL_DRAFT_FAILED -> REPORT_READY. Re-attempt the Claude Email Draft Generator step only. */
export async function retryEmailDraft(reportId: string) {
  return guardedUpdate(
    reportId,
    [ReportStatus.EMAIL_DRAFT_FAILED],
    { status: ReportStatus.REPORT_READY, lastErrorMessage: null },
    "retry email draft (EMAIL_DRAFT_FAILED -> REPORT_READY)",
  );
}

/** EMAIL_DRAFTED -> PENDING_APPROVAL. Surfaces the report in the human approval queue. */
export async function submitForApproval(reportId: string) {
  return guardedUpdate(
    reportId,
    [ReportStatus.EMAIL_DRAFTED],
    { status: ReportStatus.PENDING_APPROVAL },
    "submit for approval (EMAIL_DRAFTED -> PENDING_APPROVAL)",
  );
}

/** PENDING_APPROVAL -> APPROVED. A human decision -- never automatic. */
export async function approveReport(reportId: string, { approvedBy }: { approvedBy: string }) {
  return guardedUpdate(
    reportId,
    [ReportStatus.PENDING_APPROVAL],
    { status: ReportStatus.APPROVED, approvedBy, approvedAt: new Date() },
    "approve report (PENDING_APPROVAL -> APPROVED)",
  );
}

/**
 * APPROVED -> PENDING_APPROVAL. "Back to draft": an approved report whose send never finished (it failed, or the
 * server restarted mid-send) goes back to the editable draft, so attachments / the email can be changed before
 * approving again. Never from SENDING (a send is running) or SENT. The approval is cleared, and so is the old send
 * error, which belonged to the approval being undone.
 */
export async function backToDraft(reportId: string) {
  return guardedUpdate(
    reportId,
    [ReportStatus.APPROVED],
    { status: ReportStatus.PENDING_APPROVAL, approvedBy: null, approvedAt: null, lastErrorMessage: null },
    "back to draft (APPROVED -> PENDING_APPROVAL)",
  );
}

/** PENDING_APPROVAL -> REJECTED. Terminal -- a rejected report's lifecycle ends here. */
export async function rejectReport(reportId: string) {
  return guardedUpdate(
    reportId,
    [ReportStatus.PENDING_APPROVAL],
    { status: ReportStatus.REJECTED },
    "reject report (PENDING_APPROVAL -> REJECTED)",
  );
}

/**
 * APPROVED -> SENDING. Atomically claims the right to actually run the send
 * automation: exactly one concurrent caller can win this conditional
 * UPDATE, so approveAndSendReport calls this immediately before invoking
 * sendEmail, and only proceeds if it wins. A second concurrent call (double
 * -click, retried request, race) loses here -- count is 0, this throws --
 * and is rejected before ever touching ClickUp.
 */
export async function markSending(reportId: string) {
  return guardedUpdate(reportId, [ReportStatus.APPROVED], { status: ReportStatus.SENDING }, "claim send (APPROVED -> SENDING)");
}

/**
 * SENDING -> APPROVED. The send automation failed (threw before reaching
 * markSent) -- reverts the claim so approveAndSendReport can legitimately be
 * retried later, instead of leaving the report stuck in SENDING forever.
 */
export async function markSendFailed(reportId: string, { errorMessage }: { errorMessage: string }) {
  return guardedUpdate(
    reportId,
    [ReportStatus.SENDING],
    { status: ReportStatus.APPROVED, lastErrorMessage: errorMessage },
    "mark send failed (SENDING -> APPROVED)",
  );
}

/**
 * SENDING -> SENT. Terminal -- only reachable from the claimed SENDING
 * state, never directly from APPROVED. `auditCommentPosted` is purely
 * observability (see SendEmailResult) -- whatever value the sender reports
 * (or omits) is recorded, but it never affects whether this transition
 * itself succeeds: by the time this is called, the email has already sent.
 */
export async function markSent(reportId: string, { auditCommentPosted }: { auditCommentPosted?: boolean } = {}) {
  return guardedUpdate(
    reportId,
    [ReportStatus.SENDING],
    { status: ReportStatus.SENT, sentAt: new Date(), auditCommentPosted: auditCommentPosted ?? null },
    "mark sent (SENDING -> SENT)",
  );
}

/**
 * PENDING_APPROVAL -> REPORT_READY. The "Regenerate" action: discards the
 * stale email draft (clearing subject/body/recipients back to null) and
 * sends the report back to the point where a fresh email draft can be
 * generated. Never touches analyticsJson/analysisJson/reportHtml -- only
 * the email draft is being redone.
 */
export async function regenerateEmailDraftFromApproval(reportId: string) {
  return guardedUpdate(
    reportId,
    [ReportStatus.PENDING_APPROVAL],
    {
      status: ReportStatus.REPORT_READY,
      emailSubject: null,
      emailBody: null,
      emailBodyHtml: null,
      resolvedRecipients: Prisma.DbNull,
      resolvedCc: Prisma.DbNull,
      resolvedClickupTaskUrl: null,
      lastErrorMessage: null,
    },
    "regenerate email draft (PENDING_APPROVAL -> REPORT_READY)",
  );
}

/** The statuses a report can be regenerated from -- everything before it's been sent, except REJECTED. */
export const REGENERABLE_REPORT_STATUSES: ReportStatus[] = [
  ReportStatus.PENDING_ANALYSIS,
  ReportStatus.ANALYSIS_FAILED,
  ReportStatus.ANALYSIS_READY,
  ReportStatus.REPORT_READY,
  ReportStatus.EMAIL_DRAFT_FAILED,
  ReportStatus.EMAIL_DRAFTED,
  ReportStatus.PENDING_APPROVAL,
  ReportStatus.APPROVED,
];

/**
 * Any REGENERABLE status -> PENDING_ANALYSIS, with freshly computed
 * analytics. Clears the approval (a regenerated report must be reviewed
 * again); the email draft
 * and PDF are rebuilt right after by the caller. Atomic like every other
 * transition: a report that moved to SENDING/SENT in the meantime is refused.
 * The caller passes the report's existing comparison target back in, so a
 * regenerate never changes what the report compares against.
 */
export async function resetReportForRegeneration(
  reportId: string,
  {
    analyticsJson,
    previousBaselineId,
    previousRunId,
  }: { analyticsJson: Prisma.InputJsonValue; previousBaselineId: string | null; previousRunId: string | null },
) {
  return guardedUpdate(
    reportId,
    // SENT only reaches here after the user confirmed the re-send.
    [...REGENERABLE_REPORT_STATUSES, ReportStatus.SENT],
    {
      status: ReportStatus.PENDING_ANALYSIS,
      auditCommentPosted: null,
      analyticsJson,
      previousBaselineId,
      previousRunId,
      approvedBy: null,
      approvedAt: null,
      lastErrorMessage: null,
    },
    "regenerate report (unsent report -> PENDING_ANALYSIS)",
  );
}
