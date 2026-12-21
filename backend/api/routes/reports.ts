import express, { Router } from "express";
import multer from "multer";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { prisma } from "../../db/client.js";
import { backToDraft, rejectReport } from "../../reporting/reportTransitions.js";
import { updateReportDraft, setCustomPdfAttachment } from "../../reporting/editReportDraft.js";
import { approveAndSendReport } from "../../reporting/approveAndSend.js";
import { markReportSentManually, countKeywordMatches, MANUAL_SEND_FROM, MIN_KEYWORD_MATCH } from "../../reporting/markSentManually.js";
import { parseBaselineFile } from "../../baselines/parseBaselineFile.js";
import { generateEmailDraft, regenerateEmailDraft, setEmailVariant } from "../../reporting/generateEmailDraft.js";
import { addExtraAttachments, removeExtraAttachment, readExtraAttachments, previewExcelAttachment, ExtraAttachmentError, MAX_EXTRA_ATTACHMENTS, MAX_EXTRA_ATTACHMENT_BYTES } from "../../reporting/extraAttachments.js";
import { createReportForRun } from "../../reporting/createReport.js";
import { buildReport } from "../../reporting/buildReport.js";
import { changeReportBaseline, regenerateReport, describeRegenerationBlock, describeReportGeneration } from "../../reporting/processVerifiedExcelUpload.js";
import { InvalidReportTransitionError } from "../../reporting/errors.js";
import type { SendEmailFn } from "../../reporting/emailSender.js";
import { isClickUpTaskUrl } from "../../reporting/clickupEmailSender.js";
import type { GenerateExcelAttachmentFn } from "../../reporting/generateExcelAttachment.js";
import { requireAuth } from "../../auth/requireAuth.js";
import { findOwnedClientOrRespond, findOwnedRunOrRespond, findOwnedReportOrRespond } from "../../auth/ownership.js";
import { expensiveActionRateLimit } from "../rateLimit.js";

// Mirrors frontend/src/components/report/reportStatus.ts's isValidEmailAddress
// exactly -- the frontend already blocks invalid entries before Save Changes
// is even clickable, this is the backend-side enforcement of that same rule
// so a malformed address can't reach the database (and therefore the
// eventual send) via a direct API call that skips the UI.
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const ATTACHMENT_TYPES: Record<string, string> = {
  ".pdf": "application/pdf",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xls": "application/vnd.ms-excel",
};

// A stored attachment, under the name the client sees: a PDF inline (opens in
// the tab), anything else as a download. A file gone from disk is a 404.
function sendAttachmentForViewing(res: express.Response, filePath: string, filename: string) {
  const ext = path.extname(filePath).toLowerCase();
  res.setHeader("Content-Type", ATTACHMENT_TYPES[ext] ?? "application/octet-stream");
  res.setHeader("Content-Disposition", `${ext === ".pdf" ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(filename)}`);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.sendFile(path.resolve(filePath), (err) => {
    if (!err || res.headersSent) return;
    res.removeHeader("Content-Disposition");
    res.status(404).json({ error: "This file is missing on the server -- remove it and upload it again." });
  });
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Same env-var/fallback convention as buildReport.ts and runs.ts -- a
// persistent disk mounted here in production, a repo-relative folder
// locally. Custom PDFs live alongside the generated ones, distinguished
// by the "-custom" suffix so neither ever collides with or overwrites
// the other.
const REPORTS_DIR = process.env.REPORTS_DIR ? path.resolve(process.env.REPORTS_DIR) : path.resolve(__dirname, "../../../reports");const uploadCustomPdf = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
const uploadSentReport = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });
const uploadExtraPdfs = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_EXTRA_ATTACHMENT_BYTES, files: MAX_EXTRA_ATTACHMENTS } });

export interface ReportsRouterDeps {
  sendEmail: SendEmailFn;
  /** Optional: omit to send without the Excel-as-PDF attachment (e.g. in tests). */
  generateExcelAttachment?: GenerateExcelAttachmentFn;
}

export function createReportsRouter({ sendEmail, generateExcelAttachment }: ReportsRouterDeps) {
  const router = Router();
  router.use(requireAuth);

  // Create: turns a completed RankingRun into a RankingReport, eagerly
  // computing analytics (pure backend code, no AI/Claude anywhere in this
  // pipeline) so the wizard's Analytics Preview step has data to show. Manual
  // entry point -- the primary UI path is now POST /runs/:id/verified-excel
  // (processVerifiedExcelUpload.ts), which resolves the comparison target
  // automatically instead of taking previousRunId/previousBaselineId here.
  router.post("/", async (req, res) => {
    const runId = req.body?.runId;
    const previousRunId = req.body?.previousRunId;
    const previousBaselineId = req.body?.previousBaselineId;
    if (typeof runId !== "string" || runId.length === 0) {
      res.status(400).json({ error: "runId is required" });
      return;
    }
    if (previousRunId !== undefined && typeof previousRunId !== "string") {
      res.status(400).json({ error: "previousRunId must be a string when provided" });
      return;
    }
    if (previousBaselineId !== undefined && typeof previousBaselineId !== "string") {
      res.status(400).json({ error: "previousBaselineId must be a string when provided" });
      return;
    }
    if (previousRunId !== undefined && previousBaselineId !== undefined) {
      res.status(400).json({ error: "previousRunId and previousBaselineId are mutually exclusive" });
      return;
    }
    if (!(await findOwnedRunOrRespond(req, res, runId, { requireActive: true }))) return;
    // previousRunId is a runId too -- validated the same way, so a report
    // can never be created diffed against another workspace's run either.
    // Not requireActive here: it's only used for historical comparison data,
    // not the client being acted on -- if the PRIMARY run's client is
    // active (checked above), diffing against an older run is fine even if
    // that older run happens to predate the client being archived later.
    if (previousRunId !== undefined && !(await findOwnedRunOrRespond(req, res, previousRunId))) return;
    // previousBaselineId: workspace-level ownership only here (no
    // findOwned*OrRespond helper exists for baselines) -- createReportForRun
    // itself additionally scopes the lookup by clientId, the same
    // defense-in-depth already relied on for previousRunId above.
    if (previousBaselineId !== undefined) {
      const baseline = await prisma.rankingBaseline.findUnique({ where: { id: previousBaselineId }, include: { client: true } });
      if (!baseline || !baseline.client.workspaceId || !req.authUser!.workspaceIds.includes(baseline.client.workspaceId)) {
        res.status(404).json({ error: "Baseline not found" });
        return;
      }
    }

    const result = await createReportForRun(runId, previousRunId, previousBaselineId);
    switch (result.outcome) {
      case "RUN_NOT_FOUND":
        res.status(404).json({ error: "Run not found" });
        return;
      case "RUN_NOT_COMPLETED":
        res.status(409).json({ error: `Run is not completed (status: ${result.runStatus})` });
        return;
      case "DUPLICATE_REPORT":
        res.status(409).json({ error: "A report already exists for this run", existingReportId: result.existingReportId });
        return;
      case "SUCCESS":
        res.status(201).json({ report: result.report });
        return;
    }
  });

  // List: reports for a client, most recent first -- backs the Reports nav page.
  router.get("/", async (req, res) => {
    const clientId = req.query.clientId;
    if (typeof clientId !== "string" || clientId.length === 0) {
      res.status(400).json({ error: "clientId query parameter is required" });
      return;
    }
    if (!(await findOwnedClientOrRespond(req, res, clientId))) return;
    const reports = await prisma.rankingReport.findMany({
      where: { clientId },
      include: { run: true },
      orderBy: { createdAt: "desc" },
    });
    res.json(reports);
  });

  // The "Build Report" wizard step: PENDING_ANALYSIS|ANALYSIS_READY ->
  // REPORT_READY. Deterministic -- no Claude call. Generates the
  // client-facing PDF once and stores it; does not send anything.
  router.post("/:id/build-report", async (req, res) => {
    if (!(await findOwnedReportOrRespond(req, res, req.params.id, { requireActive: true }))) return;
    try {
      const result = await buildReport(req.params.id);
      res.json(result);
    } catch (err) {
      if (err instanceof InvalidReportTransitionError) {
        res.status(409).json({ error: err.message });
        return;
      }
      throw err;
    }
  });

  // Streams the exact PDF artifact written by buildReport -- backs the PDF
  // Preview page's viewer AND is the same file generateExcelPdfAttachment
  // reads at send time. One generated file, read twice, never regenerated.
  router.get("/:id/pdf", async (req, res) => {
    const report = await findOwnedReportOrRespond(req, res, req.params.id);
    if (!report) return;
    if (!report.clientPdfPath) {
      res.status(404).json({ error: "Report has no generated PDF yet -- build the report first." });
      return;
    }
    res.setHeader("Content-Type", "application/pdf");
    res.sendFile(report.clientPdfPath);
  });

  // Preview: the full report -- analytics, analysis, rendered HTML, and
  // the current email draft/recipients/status, all in one place.
  router.get("/:id", async (req, res) => {
    if (!(await findOwnedReportOrRespond(req, res, req.params.id))) return;
    // Re-fetched with the original include shape (client/run/previousRun,
    // no nested run.client) -- the ownership check above already confirmed
    // this id is safe to return; this second query keeps the response
    // shape exactly what the frontend has always gotten.
    const report = await prisma.rankingReport.findUniqueOrThrow({
      where: { id: req.params.id },
      include: { client: true, run: true, previousRun: true, previousBaseline: true, sends: { orderBy: { sentAt: "desc" } } },
    });
    res.json(report);
  });

  // Edit recipients/cc/subject/body -- only while the report is sitting in
  // the approval queue (PENDING_APPROVAL). Human editing, never AI-decided.
  // These are the exact values approveAndSendReport reads at send time
  // (see approveAndSend.ts) -- there is no separate "confirmed" copy, so
  // validating and persisting here IS what the eventual send uses.
  router.patch("/:id", async (req, res) => {
    if (!(await findOwnedReportOrRespond(req, res, req.params.id, { requireActive: true }))) return;
    const { emailSubject, emailBody, emailBodyHtml, resolvedRecipients, resolvedCc, resolvedClickupTaskUrl, attachmentSource } = req.body ?? {};
    // "none": send only the extra files, without the report PDF (2026-11-03).
    if (attachmentSource !== undefined && attachmentSource !== "generated" && attachmentSource !== "custom" && attachmentSource !== "none" && attachmentSource !== "baseline") {
      res.status(400).json({ error: 'attachmentSource must be "generated", "custom", "none" or "baseline"' });
      return;
    }
    if (attachmentSource === "custom") {
      const report = await prisma.rankingReport.findUniqueOrThrow({ where: { id: req.params.id } });
      if (!report.customPdfPath) {
        res.status(409).json({ error: "No custom PDF has been uploaded yet -- upload one before switching attachmentSource to \"custom\"." });
        return;
      }
    }
    if (resolvedRecipients !== undefined) {
      if (!Array.isArray(resolvedRecipients)) {
        res.status(400).json({ error: "resolvedRecipients must be an array of email addresses" });
        return;
      }
      const invalidRecipients = resolvedRecipients.filter((r: unknown) => typeof r !== "string" || !EMAIL_PATTERN.test(r));
      if (invalidRecipients.length > 0) {
        res.status(400).json({ error: `resolvedRecipients contains invalid email address(es): ${invalidRecipients.join(", ")}` });
        return;
      }
    }
    // Cc is optional -- unlike resolvedRecipients, an empty array is valid
    // and expected (most reports have no cc at all).
    if (resolvedCc !== undefined) {
      if (!Array.isArray(resolvedCc)) {
        res.status(400).json({ error: "resolvedCc must be an array of email addresses" });
        return;
      }
      const invalidCc = resolvedCc.filter((r: unknown) => typeof r !== "string" || !EMAIL_PATTERN.test(r));
      if (invalidCc.length > 0) {
        res.status(400).json({ error: `resolvedCc contains invalid email address(es): ${invalidCc.join(", ")}` });
        return;
      }
    }
    if (resolvedClickupTaskUrl !== undefined && resolvedClickupTaskUrl !== null && typeof resolvedClickupTaskUrl !== "string") {
      res.status(400).json({ error: "resolvedClickupTaskUrl must be a string or null" });
      return;
    }
    if (typeof resolvedClickupTaskUrl === "string" && resolvedClickupTaskUrl.trim() && !isClickUpTaskUrl(resolvedClickupTaskUrl)) {
      res.status(400).json({ error: "The ClickUp task link must be an https://app.clickup.com/... address." });
      return;
    }
    try {
      const updated = await updateReportDraft(req.params.id, { emailSubject, emailBody, emailBodyHtml, resolvedRecipients, resolvedCc, resolvedClickupTaskUrl, attachmentSource });
      res.json(updated);
    } catch (err) {
      if (err instanceof InvalidReportTransitionError) {
        res.status(409).json({ error: err.message });
        return;
      }
      throw err;
    }
  });

  // Upload a custom PDF to attach instead of the generated report. Never
  // touches clientPdfPath -- the generated PDF is a permanent record,
  // stored separately from customPdfPath, regardless of which one this
  // report ends up sending with. Uploading immediately switches
  // attachmentSource to "custom" (see setCustomPdfAttachment); switching
  // back to "generated" is a plain PATCH and doesn't require re-uploading
  // later if the user changes their mind again.
  router.post("/:id/custom-pdf", uploadCustomPdf.single("file"), async (req, res) => {
    const reportId = req.params.id as string;
    const owned = await findOwnedReportOrRespond(req, res, reportId, { requireActive: true });
    if (!owned) return;
    const file = req.file;
    if (!file) {
      res.status(400).json({ error: "file is required" });
      return;
    }
    // Checked by content, not just filename/mimetype (both are trivially
    // spoofable from a raw multipart request) -- a real PDF always starts
    // with this exact 5-byte signature.
    if (!file.buffer.subarray(0, 5).equals(Buffer.from("%PDF-"))) {
      res.status(400).json({ error: "File does not look like a valid PDF (missing %PDF- signature)." });
      return;
    }
    // A new file every upload, and the old one removed only once the report accepted the new one: writing
    // over one fixed name BEFORE the status check meant a refused upload (report already APPROVED/SENDING)
    // still replaced the PDF the next send attaches (audit 2026-10-27).
    await mkdir(REPORTS_DIR, { recursive: true });
    const storedPath = path.join(REPORTS_DIR, `${reportId}-custom-${randomUUID()}.pdf`);
    await writeFile(storedPath, file.buffer);
    try {
      const updated = await setCustomPdfAttachment(reportId, storedPath, file.originalname);
      if (owned.customPdfPath && owned.customPdfPath !== storedPath) await unlink(owned.customPdfPath).catch(() => undefined);
      res.json(updated);
    } catch (err) {
      await unlink(storedPath).catch(() => undefined);
      if (err instanceof InvalidReportTransitionError) {
        res.status(409).json({ error: err.message });
        return;
      }
      throw err;
    }
  });

  // Extra PDF/Excel files sent TOGETHER WITH the report PDF (e.g. Google
  // Analytics reports) -- upload one or more, or remove one. Only while the
  // report awaits approval, like every draft edit.
  const receiveExtraPdfs: express.RequestHandler = (req, res, next) =>
    uploadExtraPdfs.array("files", MAX_EXTRA_ATTACHMENTS)(req, res, (err: unknown) => {
      if (err instanceof multer.MulterError) {
        const message =
          err.code === "LIMIT_FILE_SIZE"
            ? "Each file must be 15 MB or smaller."
            : err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_UNEXPECTED_FILE"
              ? `Upload at most ${MAX_EXTRA_ATTACHMENTS} files at a time.`
              : err.message;
        res.status(400).json({ error: message });
        return;
      }
      next(err);
    });

  router.post("/:id/extra-attachments", receiveExtraPdfs, async (req, res) => {
    const reportId = req.params.id as string;
    if (!(await findOwnedReportOrRespond(req, res, reportId, { requireActive: true }))) return;
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    try {
      const updated = await addExtraAttachments(reportId, files.map((f) => ({ buffer: f.buffer, originalname: f.originalname })));
      res.json(updated);
    } catch (err) {
      if (err instanceof ExtraAttachmentError) {
        res.status(400).json({ error: err.message });
        return;
      }
      if (err instanceof InvalidReportTransitionError) {
        res.status(409).json({ error: "Attachments can only be changed while the report is waiting for approval." });
        return;
      }
      throw err;
    }
  });

  // The eye buttons on the Attachments card: open the exact stored file. A PDF
  // opens in the browser tab; an Excel file (browsers can't show it) downloads.
  router.get("/:id/custom-pdf", async (req, res) => {
    const report = await findOwnedReportOrRespond(req, res, req.params.id as string);
    if (!report) return;
    if (!report.customPdfPath) {
      res.status(404).json({ error: "No custom PDF has been uploaded for this report." });
      return;
    }
    sendAttachmentForViewing(res, report.customPdfPath, report.customPdfFilename ?? path.basename(report.customPdfPath));
  });

  router.get("/:id/extra-attachments/:attachmentId", async (req, res) => {
    const report = await findOwnedReportOrRespond(req, res, req.params.id as string);
    if (!report) return;
    const attachment = readExtraAttachments(report.extraAttachments).find((a) => a.id === req.params.attachmentId);
    if (!attachment) {
      res.status(404).json({ error: "Attachment not found." });
      return;
    }
    sendAttachmentForViewing(res, attachment.path, attachment.filename);
  });

  // Excel attachments can't be shown by the browser, so the viewer gets the cells as JSON.
  router.get("/:id/extra-attachments/:attachmentId/preview", async (req, res) => {
    const report = await findOwnedReportOrRespond(req, res, req.params.id as string);
    if (!report) return;
    const attachment = readExtraAttachments(report.extraAttachments).find((a) => a.id === req.params.attachmentId);
    if (!attachment) {
      res.status(404).json({ error: "Attachment not found." });
      return;
    }
    try {
      const preview = await previewExcelAttachment(attachment.path);
      if (!preview) {
        res.status(415).json({ error: "This file type can't be previewed here -- download it to view." });
        return;
      }
      res.json(preview);
    } catch {
      res.status(422).json({ error: "This Excel file couldn't be read for the preview -- download it to view." });
    }
  });

  router.delete("/:id/extra-attachments/:attachmentId", async (req, res) => {
    const reportId = req.params.id as string;
    if (!(await findOwnedReportOrRespond(req, res, reportId, { requireActive: true }))) return;
    try {
      const updated = await removeExtraAttachment(reportId, req.params.attachmentId as string);
      res.json(updated);
    } catch (err) {
      if (err instanceof ExtraAttachmentError) {
        res.status(404).json({ error: err.message });
        return;
      }
      if (err instanceof InvalidReportTransitionError) {
        res.status(409).json({ error: "Attachments can only be changed while the report is waiting for approval." });
        return;
      }
      throw err;
    }
  });

  // Regular / Google Analytics email template toggle: replaces the draft
  // body with the chosen template (subject/recipients untouched).
  router.post("/:id/email-variant", async (req, res) => {
    const reportId = req.params.id as string;
    if (!(await findOwnedReportOrRespond(req, res, reportId, { requireActive: true }))) return;
    const variant = req.body?.variant;
    if (variant !== "regular" && variant !== "ga") {
      res.status(400).json({ error: 'variant must be "regular" or "ga"' });
      return;
    }
    try {
      res.json(await setEmailVariant(reportId, variant));
    } catch (err) {
      if (err instanceof InvalidReportTransitionError) {
        res.status(409).json({ error: "The email can only be changed while the report is waiting for approval." });
        return;
      }
      throw err;
    }
  });

  // The one action that can actually send an email. Recipients are read
  // from what was already resolved from ClientReportConfig at draft time --
  // this endpoint never accepts a recipient list from the request body.
  // approvedBy is likewise never client-supplied -- it's the authenticated
  // session's own email, so the audit trail can't be spoofed by whatever a
  // request happens to send.
  router.post("/:id/approve-and-send", expensiveActionRateLimit, async (req, res) => {
    if (!(await findOwnedReportOrRespond(req, res, req.params.id as string, { requireActive: true }))) return;
    const approvedBy = req.authUser!.email;
    // "Send anyway" after a same-subject block -- only a literal true counts.
    const allowDuplicateSubject = req.body?.allowDuplicateSubject === true;
    const result = await approveAndSendReport(req.params.id as string, { approvedBy, sendEmail, generateExcelAttachment, allowDuplicateSubject });
    const statusCode =
      result.outcome === "SENT"
        ? 200
        : result.outcome === "ALREADY_PROCESSED"
          ? 409
          : result.outcome === "NO_RECIPIENTS"
            ? 422
            : 502;
    res.status(statusCode).json(result);
  });

  // "Mark as sent manually" -- the report went out outside the dashboard (ClickUp by hand, or the team's
  // own file instead of the generated one). Step 1: read the file the client actually got and show its
  // ranks, date and how many of this report's keywords it has. Writes nothing.
  router.post("/:id/sent-manually/preview", uploadSentReport.single("file"), async (req, res) => {
    const reportId = req.params.id as string;
    if (!(await findOwnedReportOrRespond(req, res, reportId, { requireActive: true }))) return;
    if (!req.file) {
      res.status(400).json({ error: "Upload the report file that was sent to the client (.xlsx or .pdf)." });
      return;
    }
    const report = await prisma.rankingReport.findUniqueOrThrow({ where: { id: reportId }, select: { status: true, runId: true } });
    if (!MANUAL_SEND_FROM.includes(report.status)) {
      res.status(409).json({ error: `This report is ${report.status.toLowerCase().replace(/_/g, " ")} -- it can't be marked as sent manually.` });
      return;
    }
    try {
      const preview = await parseBaselineFile(req.file.buffer);
      const runRows = await prisma.rankingRow.findMany({ where: { runId: report.runId }, select: { keyword: true } });
      const { matched, total } = countKeywordMatches(runRows.map((r) => r.keyword), preview.rows);
      res.json({ ...preview, sourceFilename: req.file.originalname, matchedKeywords: matched, totalKeywords: total, minMatch: MIN_KEYWORD_MATCH });
    } catch (err) {
      res.status(422).json({ error: (err as Error).message });
    }
  });

  // Step 2: mark it SENT (no email goes out) and save exactly the reviewed rows as this run's baseline.
  router.post("/:id/sent-manually", async (req, res) => {
    const reportId = req.params.id as string;
    if (!(await findOwnedReportOrRespond(req, res, reportId, { requireActive: true }))) return;
    const { sourceFilename, sourceType, baselineDate, sentAt, rows } = req.body ?? {};
    if (typeof sourceFilename !== "string" || sourceFilename.length === 0) {
      res.status(400).json({ error: "sourceFilename is required" });
      return;
    }
    if (sourceType !== "EXCEL" && sourceType !== "PDF") {
      res.status(400).json({ error: 'sourceType must be "EXCEL" or "PDF"' });
      return;
    }
    if (typeof baselineDate !== "string" || typeof sentAt !== "string") {
      res.status(400).json({ error: "baselineDate and sentAt are required" });
      return;
    }
    const result = await markReportSentManually(reportId, {
      markedBy: req.authUser!.email,
      sentAt: new Date(sentAt),
      file: { sourceFilename, sourceType, baselineDate: new Date(baselineDate), rows },
    });
    switch (result.outcome) {
      case "SENT":
        res.json(result);
        return;
      case "NOT_FOUND":
        res.status(404).json({ error: "Report not found" });
        return;
      case "WRONG_STATUS":
        res.status(409).json({ error: `This report is ${result.status.toLowerCase().replace(/_/g, " ")} -- it can't be marked as sent manually.` });
        return;
      case "INVALID":
        res.status(400).json({ error: result.error });
        return;
      case "WRONG_FILE":
        res.status(422).json({
          error: `This file has only ${result.matched} of this report's ${result.total} keywords -- it looks like a different client's or an older report. Upload the report that was actually sent.`,
        });
        return;
    }
  });

  // "Back to draft": an approved report that hasn't been sent goes back to Pending approval, so its files and
  // email can be changed again (attachments are locked once approved).
  router.post("/:id/back-to-draft", async (req, res) => {
    if (!(await findOwnedReportOrRespond(req, res, req.params.id, { requireActive: true }))) return;
    try {
      res.json(await backToDraft(req.params.id));
    } catch (err) {
      if (err instanceof InvalidReportTransitionError) {
        res.status(409).json({ error: "Only an approved report that hasn't been sent can go back to draft." });
        return;
      }
      throw err;
    }
  });

  router.post("/:id/reject", async (req, res) => {
    if (!(await findOwnedReportOrRespond(req, res, req.params.id, { requireActive: true }))) return;
    try {
      const rejected = await rejectReport(req.params.id);
      res.json(rejected);
    } catch (err) {
      if (err instanceof InvalidReportTransitionError) {
        res.status(409).json({ error: err.message });
        return;
      }
      throw err;
    }
  });

  // The missing link between report creation (which stops at REPORT_READY)
  // and the approval queue: drives the existing, unmodified generateEmailDraft
  // service (REPORT_READY -> EMAIL_DRAFTED -> PENDING_APPROVAL). Was never
  // exposed via the router before -- only its sibling regenerateEmailDraft
  // (PENDING_APPROVAL -> ... -> PENDING_APPROVAL) was, which cannot run this
  // first draft since it requires PENDING_APPROVAL as its starting state.
  router.post("/:id/generate-email-draft", async (req, res) => {
    if (!(await findOwnedReportOrRespond(req, res, req.params.id, { requireActive: true }))) return;
    try {
      const result = await generateEmailDraft(req.params.id);
      res.json(result);
    } catch (err) {
      if (err instanceof InvalidReportTransitionError) {
        res.status(409).json({ error: err.message });
        return;
      }
      throw err;
    }
  });

  // "Regenerate report": rebuild the comparison, PDF (dated today) and email
  // draft from the run's current verified rows, with no new upload. Allowed
  // until the report is being sent or has been sent.
  router.post("/:id/regenerate-report", expensiveActionRateLimit, async (req, res) => {
    const reportId = req.params.id as string;
    if (!(await findOwnedReportOrRespond(req, res, reportId, { requireActive: true }))) return;
    const result = await regenerateReport(reportId, req.authUser!.email, { confirmResend: req.body?.confirmResend === true });
    switch (result.outcome) {
      case "REPORT_NOT_FOUND":
      case "RUN_NOT_FOUND":
        res.status(404).json({ error: "Report not found" });
        return;
      case "RUN_NOT_COMPLETED":
        res.status(409).json({ error: "This report's run hasn't finished fetching rankings." });
        return;
      case "REPORT_LOCKED":
      case "RESEND_CONFIRMATION_REQUIRED":
      case "BASELINE_IN_USE": {
        const { status, body } = describeRegenerationBlock(result);
        res.status(status).json(body);
        return;
      }
      case "DUPLICATE_REPORT":
        res.status(409).json({ error: "This report is already being regenerated. Refresh and try again." });
        return;
      case "SUCCESS":
        res.json(describeReportGeneration(result));
        return;
    }
  });

  // "Compare against": pick which of the client's earlier rankings an unsent
  // report compares with, then rebuild it (see changeReportBaseline).
  router.post("/:id/previous-baseline", expensiveActionRateLimit, async (req, res) => {
    const reportId = req.params.id as string;
    if (!(await findOwnedReportOrRespond(req, res, reportId, { requireActive: true }))) return;
    const baselineId = req.body?.baselineId;
    if (typeof baselineId !== "string" || baselineId.length === 0) {
      res.status(400).json({ error: "baselineId is required" });
      return;
    }
    const result = await changeReportBaseline(reportId, baselineId, req.authUser!.email);
    switch (result.outcome) {
      case "REPORT_NOT_FOUND":
      case "RUN_NOT_FOUND":
        res.status(404).json({ error: "Report not found" });
        return;
      case "BASELINE_NOT_ALLOWED":
        res.status(400).json({ error: result.error });
        return;
      case "RUN_NOT_COMPLETED":
        res.status(409).json({ error: "This report's run hasn't finished fetching rankings." });
        return;
      case "REPORT_LOCKED":
      case "RESEND_CONFIRMATION_REQUIRED":
      case "BASELINE_IN_USE": {
        const { status, body } = describeRegenerationBlock(result);
        res.status(status).json(body);
        return;
      }
      case "DUPLICATE_REPORT":
        res.status(409).json({ error: "This report is already being regenerated. Refresh and try again." });
        return;
      case "SUCCESS":
        res.json(describeReportGeneration(result));
        return;
    }
  });

  router.post("/:id/regenerate", async (req, res) => {
    if (!(await findOwnedReportOrRespond(req, res, req.params.id, { requireActive: true }))) return;
    try {
      const result = await regenerateEmailDraft(req.params.id);
      res.json(result);
    } catch (err) {
      if (err instanceof InvalidReportTransitionError) {
        res.status(409).json({ error: err.message });
        return;
      }
      throw err;
    }
  });

  return router;
}
