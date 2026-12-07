import { readFile } from "node:fs/promises";
import path from "node:path";
import { prisma } from "../db/client.js";
import type { WelcomeEmail } from "@prisma/client";
import type { SendEmailFn } from "../reporting/emailSender.js";
import { isClickUpTaskUrl } from "../reporting/clickupEmailSender.js";
import { toClickUpTaskId, ProspectClientError } from "../domainIntel/prospectClient.js";

// Welcome Onboard email (2026-12-04) -- see the WelcomeEmail model in prisma/schema.prisma.
//
// Flow: CS adds the new client (name, ClickUp task, emails, project, scope, kickoff slots, SOW PDF) ->
// once nothing is missing the draft is built from the "welcome" template (no AI) and waits as
// PENDING_APPROVAL -> a person approves (dashboard, or the WhatsApp bot after CS says "ok") -> it is sent
// ONCE through the client's ClickUp task Email tab, with the SOW attached -> SENT, recorded on the row.

export const CS_WORKSPACE_SLUG = "cs";
export const WELCOME_TEMPLATE_KEY = "welcome";

export const WELCOME_STATUS = { INCOMPLETE: "INCOMPLETE", PENDING_APPROVAL: "PENDING_APPROVAL", SENT: "SENT" } as const;

/** Placeholders the template may use. Anything else in {braces} is left as typed. */
export const WELCOME_PLACEHOLDERS = ["client", "project", "scope", "timeline", "project_manager", "point_of_contact", "kickoff_options"] as const;

// Stand-in until the team pastes their real welcome email (the Nutra Novel one) in Settings -> Welcome template.
export const DEFAULT_WELCOME_TEMPLATE = {
  subject: "Welcome Onboard – {project} | {client}",
  body:
    "Dear {client} Team,\n\n" +
    "Welcome onboard! We're delighted to start working with you on {project}.\n\n" +
    "Here is a quick summary of the agreed scope:\n{scope}\n\n" +
    "Timeline: {timeline}\n\n" +
    "Your project manager will be {project_manager}, and your point of contact at SySpree will be {point_of_contact}. " +
    "The detailed Scope of Work is attached for your reference.\n\n" +
    "To get started, we'd like to schedule a kickoff meeting. Please let us know which of these times works best for you:\n" +
    "{kickoff_options}\n\n" +
    "We look forward to a great partnership.\n\n" +
    "Thanks & Regards,\nTeam SySpree",
};

export class WelcomeInputError extends Error {}
export class WelcomeSendError extends Error {}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** "a@x.com, b@y.com" / one per line / an array -> trimmed, de-duplicated addresses; any bad one is refused. */
export function parseEmails(value: unknown, label: string): string[] {
  const parts = Array.isArray(value) ? value.map(String) : typeof value === "string" ? value.split(/[\s,;]+/) : [];
  const out: string[] = [];
  for (const raw of parts) {
    const e = raw.trim();
    if (!e) continue;
    if (!EMAIL_PATTERN.test(e)) throw new WelcomeInputError(`"${e}" in ${label} isn't an email address.`);
    if (!out.some((o) => o.toLowerCase() === e.toLowerCase())) out.push(e);
  }
  return out;
}

/** A pasted ClickUp task link or ID -> the bare task ID (null when empty). */
export function parseTaskId(value: unknown): string | null {
  try {
    const id = toClickUpTaskId(String(value ?? ""));
    if (id && !isClickUpTaskUrl(`https://app.clickup.com/t/${id}`)) throw new WelcomeInputError("That ClickUp task doesn't look right.");
    return id;
  } catch (err) {
    if (err instanceof ProspectClientError) throw new WelcomeInputError(err.message);
    throw err;
  }
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map(String).filter((s) => s.trim()) : []);
const text = (v: string | null | undefined) => (v ?? "").trim();

/** What still has to be filled in before a draft can go for approval (empty = ready). */
export function missingForWelcome(w: Pick<WelcomeEmail, "to" | "clickupTaskId" | "projectName" | "scopeSummary" | "projectManager" | "pointOfContact" | "kickoffSlots" | "sowFileName">): string[] {
  const missing: string[] = [];
  if (strings(w.to).length === 0) missing.push("client email");
  if (!text(w.clickupTaskId)) missing.push("ClickUp task");
  if (!text(w.projectName)) missing.push("project name");
  if (!text(w.scopeSummary)) missing.push("scope summary");
  if (!text(w.projectManager)) missing.push("project manager");
  if (!text(w.pointOfContact)) missing.push("point of contact");
  if (strings(w.kickoffSlots).length === 0) missing.push("kickoff time options");
  if (!w.sowFileName) missing.push("SOW PDF");
  return missing;
}

export function fillTemplate(template: string, values: Record<string, string>): string {
  return template.replace(/\{([a-z_]+)\}/g, (whole, key: string) => (key in values ? values[key] : whole));
}

export async function getWelcomeTemplate(): Promise<{ subject: string; body: string; updatedBy: string | null; updatedAt: Date | null; isDefault: boolean }> {
  const row = await prisma.emailTemplate.findUnique({ where: { key: WELCOME_TEMPLATE_KEY } });
  if (!row) return { ...DEFAULT_WELCOME_TEMPLATE, updatedBy: null, updatedAt: null, isDefault: true };
  return { subject: row.subject, body: row.body, updatedBy: row.updatedBy, updatedAt: row.updatedAt, isDefault: false };
}

export async function saveWelcomeTemplate(subject: string, body: string, updatedBy: string) {
  if (!subject.trim() || !body.trim()) throw new WelcomeInputError("The template needs a subject and a body.");
  await prisma.emailTemplate.upsert({
    where: { key: WELCOME_TEMPLATE_KEY },
    create: { key: WELCOME_TEMPLATE_KEY, subject: subject.trim(), body: body.trim(), updatedBy },
    update: { subject: subject.trim(), body: body.trim(), updatedBy },
  });
  // Drafts nobody edited by hand follow the new wording straight away.
  const open = await prisma.welcomeEmail.findMany({ where: { sentAt: null, sendingAt: null, draftEditedBy: null }, select: { id: true } });
  for (const w of open) await refreshWelcomeDraft(w.id);
}

export function buildWelcomeDraft(template: { subject: string; body: string }, w: WelcomeEmail): { subject: string; body: string } {
  const slots = strings(w.kickoffSlots);
  const values: Record<string, string> = {
    client: text(w.clientName),
    project: text(w.projectName),
    scope: text(w.scopeSummary),
    timeline: text(w.timeline) || "as per the attached Scope of Work",
    project_manager: text(w.projectManager),
    point_of_contact: text(w.pointOfContact),
    kickoff_options: slots.map((s, i) => `${i + 1}. ${s}`).join("\n"),
  };
  return { subject: fillTemplate(template.subject, values).trim(), body: fillTemplate(template.body, values).trim() };
}

/**
 * Re-checks what is missing and moves the row between INCOMPLETE and PENDING_APPROVAL. The draft text is
 * rebuilt from the template unless someone edited it by hand (draftEditedBy). A sent (or sending) row is
 * never touched.
 */
export async function refreshWelcomeDraft(id: string): Promise<WelcomeEmail> {
  const w = await prisma.welcomeEmail.findUniqueOrThrow({ where: { id } });
  if (w.sentAt || w.sendingAt) return w;
  const missing = missingForWelcome(w);
  if (missing.length > 0) {
    return prisma.welcomeEmail.update({ where: { id }, data: { status: WELCOME_STATUS.INCOMPLETE, pendingAt: null } });
  }
  const draft = w.draftEditedBy && w.subject && w.body ? { subject: w.subject, body: w.body } : buildWelcomeDraft(await getWelcomeTemplate(), w);
  const becamePending = w.status !== WELCOME_STATUS.PENDING_APPROVAL;
  return prisma.welcomeEmail.update({
    where: { id },
    data: { ...draft, status: WELCOME_STATUS.PENDING_APPROVAL, ...(becamePending ? { pendingAt: new Date() } : {}) },
  });
}

export interface WelcomeInput {
  clientName?: unknown;
  projectName?: unknown;
  clickupTask?: unknown;
  to?: unknown;
  cc?: unknown;
  scopeSummary?: unknown;
  timeline?: unknown;
  projectManager?: unknown;
  pointOfContact?: unknown;
  kickoffSlots?: unknown;
}

function cleanInput(input: WelcomeInput) {
  const data: Record<string, unknown> = {};
  const str = (v: unknown) => (v == null ? null : String(v).trim() || null);
  if (input.clientName !== undefined) {
    const name = str(input.clientName);
    if (!name) throw new WelcomeInputError("Add the client's name.");
    data.clientName = name.slice(0, 200);
  }
  if (input.projectName !== undefined) data.projectName = str(input.projectName)?.slice(0, 200) ?? null;
  if (input.clickupTask !== undefined) data.clickupTaskId = parseTaskId(input.clickupTask);
  if (input.to !== undefined) data.to = parseEmails(input.to, "To");
  if (input.cc !== undefined) data.cc = parseEmails(input.cc, "CC");
  if (input.scopeSummary !== undefined) data.scopeSummary = str(input.scopeSummary)?.slice(0, 5000) ?? null;
  if (input.timeline !== undefined) data.timeline = str(input.timeline)?.slice(0, 500) ?? null;
  if (input.projectManager !== undefined) data.projectManager = str(input.projectManager)?.slice(0, 200) ?? null;
  if (input.pointOfContact !== undefined) data.pointOfContact = str(input.pointOfContact)?.slice(0, 300) ?? null;
  if (input.kickoffSlots !== undefined) {
    const slots = (Array.isArray(input.kickoffSlots) ? input.kickoffSlots : String(input.kickoffSlots ?? "").split("\n"))
      .map((s) => String(s).trim())
      .filter(Boolean)
      .slice(0, 5);
    data.kickoffSlots = slots;
  }
  return data;
}

export async function createWelcome(workspaceId: string, input: WelcomeInput, createdBy: string): Promise<WelcomeEmail> {
  if (input.clientName === undefined) throw new WelcomeInputError("Add the client's name.");
  const data = cleanInput(input);
  const row = await prisma.welcomeEmail.create({ data: { ...(data as { clientName: string }), workspaceId, createdBy } });
  return refreshWelcomeDraft(row.id);
}

export async function updateWelcome(id: string, input: WelcomeInput): Promise<WelcomeEmail> {
  const w = await prisma.welcomeEmail.findUniqueOrThrow({ where: { id } });
  if (w.sentAt || w.sendingAt) throw new WelcomeSendError("Already sent -- it can't be changed any more.");
  await prisma.welcomeEmail.update({ where: { id }, data: cleanInput(input) });
  return refreshWelcomeDraft(id);
}

/** Someone edited the subject/body by hand -- kept as typed from now on (null/empty = back to the template). */
export async function editWelcomeDraft(id: string, subject: unknown, body: unknown, editedBy: string): Promise<WelcomeEmail> {
  const w = await prisma.welcomeEmail.findUniqueOrThrow({ where: { id } });
  if (w.sentAt || w.sendingAt) throw new WelcomeSendError("Already sent -- it can't be changed any more.");
  const s = String(subject ?? "").trim();
  const b = String(body ?? "").trim();
  if (!s || !b) {
    await prisma.welcomeEmail.update({ where: { id }, data: { draftEditedBy: null } });
  } else {
    await prisma.welcomeEmail.update({ where: { id }, data: { subject: s.slice(0, 300), body: b.slice(0, 20000), draftEditedBy: editedBy } });
  }
  return refreshWelcomeDraft(id);
}

export async function setWelcomeSow(id: string, sowFileName: string | null): Promise<WelcomeEmail> {
  const w = await prisma.welcomeEmail.findUniqueOrThrow({ where: { id } });
  if (w.sentAt || w.sendingAt) throw new WelcomeSendError("Already sent -- it can't be changed any more.");
  await prisma.welcomeEmail.update({ where: { id }, data: { sowFileName } });
  return refreshWelcomeDraft(id);
}

export function sowPath(uploadsDir: string, id: string) {
  return path.join(uploadsDir, "welcome-sow", `${id}.pdf`);
}

export interface ApproveWelcomeOptions {
  approvedBy: string;
  via: "dashboard" | "whatsapp";
  sendEmail: SendEmailFn;
  uploadsDir: string;
  /** Admin only: send it again even though it was already sent. */
  resend?: boolean;
}

/**
 * Approve & send -- ONCE. The row is claimed atomically first (sendingAt), so two clicks, two tabs or the
 * bot and a person at the same time can never send twice. A failed send releases the claim and keeps the
 * error, so it can be tried again. Once ClickUp confirmed the email, a failure to save is only logged
 * (the row stays "sending", which blocks a second send) -- never reported as a failed send.
 */
export async function approveAndSendWelcome(id: string, opts: ApproveWelcomeOptions): Promise<{ messageId: string }> {
  const w = await prisma.welcomeEmail.findUniqueOrThrow({ where: { id }, include: { workspace: { select: { slug: true } } } });
  if (w.sendingAt) throw new WelcomeSendError("It's being sent right now -- refresh in a minute.");
  if (w.sentAt && !opts.resend) throw new WelcomeSendError(`Already sent on ${w.sentAt.toISOString().slice(0, 10)} -- a welcome email goes to a client only once.`);
  const missing = missingForWelcome(w);
  if (missing.length) throw new WelcomeSendError(`Missing: ${missing.join(", ")}.`);
  if (!w.sentAt && w.status !== WELCOME_STATUS.PENDING_APPROVAL) throw new WelcomeSendError("This draft isn't ready for approval yet.");
  if (!w.subject || !w.body) throw new WelcomeSendError("The draft is empty -- open it and check.");

  // Read the SOW BEFORE claiming, so a missing file never leaves the row stuck in "sending".
  const sow = await readFile(sowPath(opts.uploadsDir, id)).catch(() => null);
  if (!sow) throw new WelcomeSendError("The SOW PDF is missing on the server -- upload it again.");

  const claimed = await prisma.welcomeEmail.updateMany({
    where: { id, sendingAt: null, ...(opts.resend ? { sentAt: { not: null } } : { sentAt: null, status: WELCOME_STATUS.PENDING_APPROVAL }) },
    data: { sendingAt: new Date(), sendError: null, sendErrorAt: null },
  });
  if (claimed.count === 0) throw new WelcomeSendError("It's already being sent (or was just sent) -- refresh the page.");

  const to = strings(w.to);
  const cc = strings(w.cc);
  let result: Awaited<ReturnType<SendEmailFn>>;
  try {
    result = await opts.sendEmail({
      to,
      cc: cc.length ? cc : undefined,
      subject: w.subject,
      bodyText: w.body,
      clickupTaskUrl: `https://app.clickup.com/t/${w.clickupTaskId}`,
      workspaceSlug: w.workspace.slug,
      extraAttachments: [{ buffer: sow, filename: w.sowFileName! }],
      allowDuplicateSubject: opts.resend === true,
    });
  } catch (err) {
    console.error(`[welcome] send failed for ${id}:`, err);
    await prisma.welcomeEmail
      .update({ where: { id }, data: { sendingAt: null, sendError: (err as Error).message.slice(0, 500), sendErrorAt: new Date() } })
      .catch(() => {});
    throw new WelcomeSendError(`The email didn't go out: ${(err as Error).message}`);
  }
  const now = new Date();
  await prisma.welcomeEmail
    .update({
      where: { id },
      data: {
        sendingAt: null,
        status: WELCOME_STATUS.SENT,
        sentAt: now,
        approvedBy: opts.approvedBy,
        approvedAt: now,
        approvedVia: opts.via,
        sentTo: to,
        sentCc: cc,
        sentSubject: w.subject,
        sentBody: w.body,
        sendError: null,
        sendErrorAt: null,
      },
    })
    .catch((err) => console.error(`[welcome] ${id} WAS SENT, but saving that failed (left "sending", which blocks a resend):`, err));
  return { messageId: result.messageId };
}

/** The shape the dashboard and the bot both see. */
export function viewWelcome(w: WelcomeEmail) {
  return {
    id: w.id,
    clientName: w.clientName,
    projectName: w.projectName,
    clickupTaskId: w.clickupTaskId,
    clickupTaskUrl: w.clickupTaskId ? `https://app.clickup.com/t/${w.clickupTaskId}` : null,
    to: strings(w.to),
    cc: strings(w.cc),
    scopeSummary: w.scopeSummary,
    timeline: w.timeline,
    projectManager: w.projectManager,
    pointOfContact: w.pointOfContact,
    kickoffSlots: strings(w.kickoffSlots),
    sowFileName: w.sowFileName,
    subject: w.subject,
    body: w.body,
    draftEditedBy: w.draftEditedBy,
    status: w.sendingAt ? "SENDING" : w.status,
    missing: w.sentAt ? [] : missingForWelcome(w),
    approvedBy: w.approvedBy,
    approvedVia: w.approvedVia,
    sentAt: w.sentAt,
    sentTo: strings(w.sentTo),
    sentCc: strings(w.sentCc),
    sendError: w.sendError,
    sendErrorAt: w.sendErrorAt,
    clientRepliedAt: w.clientRepliedAt,
    clientReplyText: w.clientReplyText,
    createdBy: w.createdBy,
    createdAt: w.createdAt,
    updatedAt: w.updatedAt,
  };
}

export type WelcomeUpdateKind = "draft_ready" | "sent" | "send_failed" | "client_replied";

/** What changed since `since`, for the WhatsApp bot (it asks every 10-15 minutes). Oldest first. */
export async function welcomeUpdatesSince(since: Date) {
  const rows = await prisma.welcomeEmail.findMany({
    where: {
      workspace: { slug: CS_WORKSPACE_SLUG },
      OR: [{ pendingAt: { gt: since } }, { sentAt: { gt: since } }, { sendErrorAt: { gt: since } }, { clientRepliedAt: { gt: since } }],
    },
  });
  const events: { kind: WelcomeUpdateKind; at: Date; welcome: ReturnType<typeof viewWelcome> }[] = [];
  for (const w of rows) {
    const view = viewWelcome(w);
    if (w.pendingAt && w.pendingAt > since && w.status === WELCOME_STATUS.PENDING_APPROVAL && !w.sentAt) events.push({ kind: "draft_ready", at: w.pendingAt, welcome: view });
    if (w.sentAt && w.sentAt > since) events.push({ kind: "sent", at: w.sentAt, welcome: view });
    if (w.sendErrorAt && w.sendErrorAt > since && w.sendError) events.push({ kind: "send_failed", at: w.sendErrorAt, welcome: view });
    if (w.clientRepliedAt && w.clientRepliedAt > since) events.push({ kind: "client_replied", at: w.clientRepliedAt, welcome: view });
  }
  events.sort((a, b) => a.at.getTime() - b.at.getTime());
  return events;
}
