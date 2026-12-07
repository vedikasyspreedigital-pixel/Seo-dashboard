import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import request from "supertest";
import { prisma } from "../backend/db/client.js";
import { createApp } from "../backend/api/app.js";
import { hashPassword } from "../backend/auth/password.js";
import { createSession, SESSION_COOKIE_NAME } from "../backend/auth/session.js";
import { createMockEmailSender, createFailingMockEmailSender } from "../backend/reporting/mockEmailSender.js";
import type { SendEmailParams } from "../backend/reporting/emailSender.js";
import { createAuthenticatedSession, type AuthFixture } from "./helpers/auth.js";
import { authedRequest } from "./helpers/authedRequest.js";
import { buildWelcomeDraft, DEFAULT_WELCOME_TEMPLATE, fillTemplate, welcomeUpdatesSince } from "../backend/welcome/welcomeEmail.js";
import { safeSowFileName } from "../backend/api/routes/welcome.js";

// Welcome Onboard email (2026-12-04): CS adds a client -> draft from the template -> approve -> sent ONCE
// through the ClickUp task with the SOW attached. Plus the WhatsApp bot's token-only API.

const BOT_TOKEN = `bot-${randomUUID()}`;
const PDF = Buffer.from("%PDF-1.4 fake scope of work");
const noCall = async () => {
  throw new Error("no DataForSEO in this test");
};

let csUser: { id: string; email: string; cookie: string };
let adminUser: { id: string; email: string; cookie: string };
let outsider: AuthFixture;
let csWorkspaceId: string;
const sent: SendEmailParams[] = [];
const savedBotToken = process.env.WELCOME_BOT_TOKEN;

async function makeCsUser(role: "member" | "admin") {
  const user = await prisma.user.create({
    data: {
      email: `welcome-test-${randomUUID()}@example.com`,
      passwordHash: hashPassword("irrelevant"),
      role,
      memberships: { create: { workspaceId: csWorkspaceId } },
    },
  });
  const session = await createSession(user.id);
  return { id: user.id, email: user.email, cookie: `${SESSION_COOKIE_NAME}=${session.id}` };
}

test.before(async () => {
  process.env.WELCOME_BOT_TOKEN = BOT_TOKEN;
  const cs = await prisma.workspace.upsert({ where: { slug: "cs" }, update: {}, create: { slug: "cs", name: "CS" } });
  csWorkspaceId = cs.id;
  csUser = await makeCsUser("member");
  adminUser = await makeCsUser("admin");
  outsider = await createAuthenticatedSession();
});

test.after(async () => {
  if (savedBotToken === undefined) delete process.env.WELCOME_BOT_TOKEN;
  else process.env.WELCOME_BOT_TOKEN = savedBotToken;
  await prisma.welcomeEmail.deleteMany({ where: { createdBy: { in: [csUser.email, adminUser.email] } } });
  for (const u of [csUser, adminUser]) {
    await prisma.session.deleteMany({ where: { userId: u.id } });
    await prisma.workspaceMembership.deleteMany({ where: { userId: u.id } });
    await prisma.user.delete({ where: { id: u.id } });
  }
  await outsider.cleanup();
  await prisma.$disconnect();
});

function appWith(sendEmail = createMockEmailSender((p) => sent.push(p))) {
  return createApp(noCall, "mock", undefined, { sendEmail });
}

const FULL = {
  clientName: "Nutra Novel",
  projectName: "Wix Studio Website Redesign",
  clickupTask: "https://app.clickup.com/t/86abc123",
  to: "research@example.com, owner@example.com",
  cc: "pm@example.com",
  scopeSummary: "- Website redesign on Wix Studio\n- 8 pages",
  timeline: "6 weeks",
  projectManager: "Aayushi",
  pointOfContact: "Caahill (caahill@example.com)",
  kickoffSlots: ["Mon 9 Dec, 11:00 AM IST", "Tue 10 Dec, 3:00 PM IST", "Wed 11 Dec, 12:00 PM IST"],
};

async function readyWelcome(app = appWith(), cookie = csUser.cookie) {
  const created = await authedRequest(app, cookie).post("/api/welcome").send(FULL);
  assert.equal(created.status, 201);
  const up = await authedRequest(app, cookie).post(`/api/welcome/${created.body.id}/sow`).attach("file", PDF, "Nutra's Scope of Work.pdf");
  assert.equal(up.status, 200);
  return up.body;
}

test("template: placeholders are filled; unknown {words} stay as typed", () => {
  assert.equal(fillTemplate("Hi {client}, {unknown}", { client: "Acme" }), "Hi Acme, {unknown}");
  const draft = buildWelcomeDraft(DEFAULT_WELCOME_TEMPLATE, {
    clientName: "Nutra Novel",
    projectName: "Wix Studio Website Redesign",
    scopeSummary: "x",
    timeline: null,
    projectManager: "Aayushi",
    pointOfContact: "Caahill (caahill@example.com)",
    kickoffSlots: ["A", "B"],
  } as never);
  assert.equal(draft.subject, "Welcome Onboard – Wix Studio Website Redesign | Nutra Novel");
  assert.match(draft.body, /1\. A\n2\. B/);
  assert.match(draft.body, /Aayushi/);
  assert.match(draft.body, /point of contact at SySpree will be Caahill \(caahill@example\.com\)/);
});

test("SOW file name: no apostrophes or path characters (ClickUp dropped Arnold's sends)", () => {
  assert.equal(safeSowFileName("Nutra's Scope of Work.pdf"), "Nutras Scope of Work.pdf");
  assert.equal(safeSowFileName("../../etc/x.PDF"), "x.pdf");
  assert.equal(safeSowFileName(""), "Scope of Work.pdf");
});

test("missing data: no draft until everything is there -- the page says what's missing", async () => {
  const app = appWith();
  const res = await authedRequest(app, csUser.cookie).post("/api/welcome").send({ clientName: "Half Done Ltd", to: "a@example.com" });
  assert.equal(res.status, 201);
  assert.equal(res.body.status, "INCOMPLETE");
  assert.equal(res.body.subject, null);
  for (const m of ["ClickUp task", "project name", "scope summary", "project manager", "point of contact", "kickoff time options", "SOW PDF"]) {
    assert.ok(res.body.missing.includes(m), `missing should list ${m}`);
  }
  const approve = await authedRequest(app, csUser.cookie).post(`/api/welcome/${res.body.id}/approve`);
  assert.equal(approve.status, 409);
  assert.match(approve.body.error, /Missing:/);
});

test("draft created once everything is filled in, waiting for approval", async () => {
  const w = await readyWelcome();
  assert.equal(w.status, "PENDING_APPROVAL");
  assert.deepEqual(w.missing, []);
  assert.equal(w.subject, "Welcome Onboard – Wix Studio Website Redesign | Nutra Novel");
  assert.equal(w.sowFileName, "Nutras Scope of Work.pdf");
  assert.deepEqual(w.to, ["research@example.com", "owner@example.com"]);
});

test("approve sends ONCE through the ClickUp task with the SOW attached; a second approve is refused", async () => {
  sent.length = 0;
  const app = appWith();
  const w = await readyWelcome(app);
  const first = await authedRequest(app, csUser.cookie).post(`/api/welcome/${w.id}/approve`);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.status, "SENT");
  assert.equal(first.body.approvedBy, csUser.email);
  assert.equal(first.body.approvedVia, "dashboard");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].clickupTaskUrl, "https://app.clickup.com/t/86abc123");
  assert.equal(sent[0].workspaceSlug, "cs");
  assert.deepEqual(sent[0].cc, ["pm@example.com"]);
  assert.equal(sent[0].extraAttachments?.[0].filename, "Nutras Scope of Work.pdf");
  assert.ok(sent[0].extraAttachments?.[0].buffer.equals(PDF));

  const again = await authedRequest(app, csUser.cookie).post(`/api/welcome/${w.id}/approve`);
  assert.equal(again.status, 409);
  assert.equal(sent.length, 1, "never a second email");
  const edit = await authedRequest(app, csUser.cookie).patch(`/api/welcome/${w.id}`).send({ projectName: "Other" });
  assert.equal(edit.status, 409, "a sent one can't be changed");
});

test("two approvals at the same moment still send only one email", async () => {
  let calls = 0;
  const slowSender = createMockEmailSender(() => {
    calls++;
  });
  const app = appWith(async (p) => {
    await new Promise((r) => setTimeout(r, 50));
    return slowSender(p);
  });
  const w = await readyWelcome(app);
  const results = await Promise.all([
    authedRequest(app, csUser.cookie).post(`/api/welcome/${w.id}/approve`),
    authedRequest(app, csUser.cookie).post(`/api/welcome/${w.id}/approve`),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  assert.equal(calls, 1);
});

test("a failed send keeps the error and can be tried again", async () => {
  const failing = appWith(createFailingMockEmailSender("ClickUp said no"));
  const w = await readyWelcome(failing);
  const res = await authedRequest(failing, csUser.cookie).post(`/api/welcome/${w.id}/approve`);
  assert.equal(res.status, 409);
  const after = await authedRequest(failing, csUser.cookie).get(`/api/welcome/${w.id}`);
  assert.equal(after.body.status, "PENDING_APPROVAL");
  assert.match(after.body.sendError, /ClickUp said no/);
  const retry = await authedRequest(appWith(), csUser.cookie).post(`/api/welcome/${w.id}/approve`);
  assert.equal(retry.status, 200);
});

test("resend on purpose is admin only", async () => {
  const app = appWith();
  const w = await readyWelcome(app, csUser.cookie);
  await authedRequest(app, csUser.cookie).post(`/api/welcome/${w.id}/approve`).expect(200);
  assert.equal((await authedRequest(app, csUser.cookie).post(`/api/welcome/${w.id}/resend`)).status, 403);
  const before = sent.length;
  assert.equal((await authedRequest(app, adminUser.cookie).post(`/api/welcome/${w.id}/resend`)).status, 200);
  assert.equal(sent.length, before + 1);
  assert.equal(sent[sent.length - 1].allowDuplicateSubject, true);
});

test("hand-edited draft is kept; template changes don't overwrite it", async () => {
  const app = appWith();
  const w = await readyWelcome(app);
  const edited = await authedRequest(app, csUser.cookie).put(`/api/welcome/${w.id}/draft`).send({ subject: "Custom subject", body: "Custom body" });
  assert.equal(edited.body.subject, "Custom subject");
  assert.equal(edited.body.draftEditedBy, csUser.email);
  const again = await authedRequest(app, csUser.cookie).patch(`/api/welcome/${w.id}`).send({ timeline: "10 weeks" });
  assert.equal(again.body.body, "Custom body");
});

test("another workspace gets 404 -- the welcome list, one email, and approving it", async () => {
  const app = appWith();
  const w = await readyWelcome(app);
  const other = authedRequest(app, outsider.cookieHeader);
  assert.equal((await other.get("/api/welcome")).status, 404);
  assert.equal((await other.get(`/api/welcome/${w.id}`)).status, 404);
  assert.equal((await other.post(`/api/welcome/${w.id}/approve`)).status, 404);
  assert.equal((await other.post("/api/welcome").send(FULL)).status, 404);
});

test("bot: lists pending drafts and approves one by ID, recording who said ok", async () => {
  sent.length = 0;
  const app = appWith();
  const w = await readyWelcome(app);
  const pending = await request(app).get("/api/bot/welcome/pending").set("Authorization", `Bearer ${BOT_TOKEN}`);
  assert.equal(pending.status, 200);
  const mine = pending.body.find((p: { id: string }) => p.id === w.id);
  assert.ok(mine, "the new draft is in the pending list");
  assert.equal(mine.subject, w.subject);
  assert.deepEqual(mine.to, w.to);

  const noName = await request(app).post(`/api/bot/welcome/${w.id}/approve`).set("Authorization", `Bearer ${BOT_TOKEN}`).send({});
  assert.equal(noName.status, 400);
  const ok = await request(app).post(`/api/bot/welcome/${w.id}/approve`).set("Authorization", `Bearer ${BOT_TOKEN}`).send({ approvedBy: "Aayushi" });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.approvedBy, "Aayushi (WhatsApp)");
  assert.equal(ok.body.approvedVia, "whatsapp");
  assert.equal(sent.length, 1);
  const twice = await request(app).post(`/api/bot/welcome/${w.id}/approve`).set("Authorization", `Bearer ${BOT_TOKEN}`).send({ approvedBy: "Aayushi" });
  assert.equal(twice.status, 409);
  assert.equal(sent.length, 1);
});

test("bot: updates since <time> -- new draft, then sent", async () => {
  const since = new Date(Date.now() - 1000);
  const app = appWith();
  const w = await readyWelcome(app);
  let events = (await welcomeUpdatesSince(since)).filter((e) => e.welcome.id === w.id);
  assert.deepEqual(events.map((e) => e.kind), ["draft_ready"]);
  await authedRequest(app, csUser.cookie).post(`/api/welcome/${w.id}/approve`).expect(200);
  const res = await request(app).get(`/api/bot/welcome/updates?since=${encodeURIComponent(since.toISOString())}`).set("Authorization", `Bearer ${BOT_TOKEN}`);
  assert.equal(res.status, 200);
  assert.ok(res.body.now);
  events = res.body.events.filter((e: { welcome: { id: string } }) => e.welcome.id === w.id);
  assert.ok(events.some((e) => e.kind === "sent"));
  assert.equal((await request(app).get("/api/bot/welcome/updates?since=nonsense").set("Authorization", `Bearer ${BOT_TOKEN}`)).status, 400);
});

test("bot key: wrong/missing key refused, and it can't reach any other part of the dashboard", async () => {
  const app = appWith();
  assert.equal((await request(app).get("/api/bot/welcome/pending")).status, 401);
  assert.equal((await request(app).get("/api/bot/welcome/pending").set("Authorization", "Bearer nope")).status, 401);
  const bot = (url: string) => request(app).get(url).set("Authorization", `Bearer ${BOT_TOKEN}`);
  for (const url of ["/api/welcome", "/api/clients", "/api/reports", "/api/runs", "/api/baseline-jobs", "/api/agent/tasks/next"]) {
    const res = await bot(url);
    assert.ok([401, 404].includes(res.status), `${url} answered ${res.status} to the bot key`);
  }
  const approveViaDashboardRoute = await request(app).post("/api/welcome/x/approve").set("Authorization", `Bearer ${BOT_TOKEN}`);
  assert.equal(approveViaDashboardRoute.status, 401);
});

test("bot API is off (404) when WELCOME_BOT_TOKEN isn't set", async () => {
  delete process.env.WELCOME_BOT_TOKEN;
  try {
    const res = await request(appWith()).get("/api/bot/welcome/pending").set("Authorization", `Bearer ${BOT_TOKEN}`);
    assert.equal(res.status, 404);
  } finally {
    process.env.WELCOME_BOT_TOKEN = BOT_TOKEN;
  }
});
