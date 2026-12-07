import { Router, type NextFunction, type Request, type Response } from "express";
import { timingSafeEqual } from "node:crypto";
import { prisma } from "../../db/client.js";
import type { SendEmailFn } from "../../reporting/emailSender.js";
import {
  approveAndSendWelcome,
  CS_WORKSPACE_SLUG,
  viewWelcome,
  WELCOME_STATUS,
  welcomeUpdatesSince,
  WelcomeSendError,
} from "../../welcome/welcomeEmail.js";
import { WELCOME_UPLOADS_DIR } from "./welcome.js";

// The WhatsApp assistant's API for Welcome Onboard emails (2026-12-04). NOT for people: no session cookie --
// every call carries WELCOME_BOT_TOKEN as "Authorization: Bearer <token>". Without that env var the whole
// router answers 404 (off by default). The key reaches ONLY these three things -- nothing else in the
// dashboard accepts it:
//   GET  /api/bot/welcome/pending               drafts waiting for approval (client, subject, body, recipients)
//   GET  /api/bot/welcome/updates?since=<ISO>   what changed since then: draft_ready / sent / send_failed /
//                                               client_replied (the bot asks every 10-15 minutes)
//   POST /api/bot/welcome/:id/approve           approve & send one, body { approvedBy: "<who said ok>" }

function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createWelcomeBotRouter(
  sendEmail?: SendEmailFn,
  getToken: () => string | undefined = () => process.env.WELCOME_BOT_TOKEN,
  uploadsDir: string = WELCOME_UPLOADS_DIR,
) {
  const router = Router();

  router.use((req: Request, res: Response, next: NextFunction) => {
    const token = getToken();
    if (!token) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    const given = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    if (!given || !sameSecret(given, token)) {
      res.status(401).json({ error: "Wrong or missing bot token." });
      return;
    }
    next();
  });

  router.get("/pending", async (_req, res) => {
    const rows = await prisma.welcomeEmail.findMany({
      where: { workspace: { slug: CS_WORKSPACE_SLUG }, status: WELCOME_STATUS.PENDING_APPROVAL, sentAt: null },
      orderBy: { pendingAt: "asc" },
    });
    res.json(rows.map(viewWelcome));
  });

  router.get("/updates", async (req, res) => {
    const since = new Date(String(req.query.since ?? ""));
    if (Number.isNaN(since.getTime())) {
      res.status(400).json({ error: "Pass ?since=<ISO time>, e.g. the 'now' from your last call." });
      return;
    }
    const now = new Date();
    res.json({ now: now.toISOString(), events: await welcomeUpdatesSince(since) });
  });

  router.post("/:id/approve", async (req, res) => {
    const approvedBy = String(req.body?.approvedBy ?? "").trim().slice(0, 100);
    if (!approvedBy) {
      res.status(400).json({ error: "Say who approved it: { approvedBy: \"<name>\" }." });
      return;
    }
    const w = await prisma.welcomeEmail.findUnique({ where: { id: req.params.id as string }, include: { workspace: { select: { slug: true } } } });
    if (!w || w.workspace.slug !== CS_WORKSPACE_SLUG) {
      res.status(404).json({ error: "Welcome email not found" });
      return;
    }
    if (!sendEmail) {
      res.status(503).json({ error: "Email sending isn't set up on this server." });
      return;
    }
    try {
      await approveAndSendWelcome(w.id, { approvedBy: `${approvedBy} (WhatsApp)`, via: "whatsapp", sendEmail, uploadsDir });
      res.json(viewWelcome(await prisma.welcomeEmail.findUniqueOrThrow({ where: { id: w.id } })));
    } catch (err) {
      if (err instanceof WelcomeSendError) {
        res.status(409).json({ error: err.message });
        return;
      }
      throw err;
    }
  });

  return router;
}
