import { Router, type Request, type Response } from "express";
import multer from "multer";
import path from "node:path";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { prisma } from "../../db/client.js";
import { requireAuth } from "../../auth/requireAuth.js";
import type { SendEmailFn } from "../../reporting/emailSender.js";
import {
  approveAndSendWelcome,
  createWelcome,
  CS_WORKSPACE_SLUG,
  editWelcomeDraft,
  getWelcomeTemplate,
  saveWelcomeTemplate,
  setWelcomeSow,
  sowPath,
  updateWelcome,
  viewWelcome,
  WELCOME_PLACEHOLDERS,
  WelcomeInputError,
  WelcomeSendError,
} from "../../welcome/welcomeEmail.js";

// Welcome Onboard emails (2026-12-04) -- the CS workspace's page. See backend/welcome/welcomeEmail.ts.
//   GET    /api/welcome                 every welcome email in the CS workspace (newest first)
//   POST   /api/welcome                 add a new client (name required; the rest can follow)
//   GET    /api/welcome/template        the editable template + its placeholders
//   PUT    /api/welcome/template        save it (subject, body)
//   GET    /api/welcome/:id             one
//   PATCH  /api/welcome/:id             change the inputs (clientName, projectName, clickupTask, to, cc,
//                                       scopeSummary, timeline, projectManager, pointOfContact, kickoffSlots)
//   PUT    /api/welcome/:id/draft       edit subject/body by hand (empty = back to the template)
//   POST   /api/welcome/:id/sow         upload the SOW PDF (field "file")
//   GET    /api/welcome/:id/sow         download it
//   POST   /api/welcome/:id/approve     approve & send through the ClickUp task -- once
//   POST   /api/welcome/:id/resend      admin only: send it again on purpose
//   DELETE /api/welcome/:id             remove one that was never sent

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const WELCOME_UPLOADS_DIR = process.env.UPLOADS_DIR ? path.resolve(process.env.UPLOADS_DIR) : path.resolve(__dirname, "../../../uploads");
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 1 } });

/** A file name ClickUp is happy with: no path characters, no quotes/apostrophes (Arnold's, 2026-12-02). */
export function safeSowFileName(original: string): string {
  const base = path.basename(original || "").replace(/\.pdf$/i, "");
  const clean = base.replace(/[\\/:*?"<>|'’‘`]/g, "").replace(/\s+/g, " ").trim().slice(0, 120);
  return `${clean || "Scope of Work"}.pdf`;
}

async function csWorkspaceFor(req: Request, res: Response) {
  const ws = await prisma.workspace.findUnique({ where: { slug: CS_WORKSPACE_SLUG } });
  if (!ws || !req.authUser!.workspaceIds.includes(ws.id)) {
    res.status(404).json({ error: "Not found" });
    return null;
  }
  return ws;
}

async function findOwned(req: Request, res: Response) {
  const w = await prisma.welcomeEmail.findUnique({ where: { id: req.params.id as string } });
  if (!w || !req.authUser!.workspaceIds.includes(w.workspaceId)) {
    res.status(404).json({ error: "Welcome email not found" });
    return null;
  }
  return w;
}

function fail(res: Response, err: unknown) {
  if (err instanceof WelcomeInputError) return res.status(400).json({ error: err.message });
  if (err instanceof WelcomeSendError) return res.status(409).json({ error: err.message });
  throw err;
}

export function createWelcomeRouter(sendEmail?: SendEmailFn, uploadsDir: string = WELCOME_UPLOADS_DIR) {
  const router = Router();
  router.use(requireAuth);

  router.get("/", async (req, res) => {
    const ws = await csWorkspaceFor(req, res);
    if (!ws) return;
    const rows = await prisma.welcomeEmail.findMany({ where: { workspaceId: ws.id }, orderBy: { createdAt: "desc" }, take: 500 });
    res.json(rows.map(viewWelcome));
  });

  router.post("/", async (req, res) => {
    const ws = await csWorkspaceFor(req, res);
    if (!ws) return;
    try {
      const w = await createWelcome(ws.id, req.body ?? {}, req.authUser!.email);
      res.status(201).json(viewWelcome(w));
    } catch (err) {
      fail(res, err);
    }
  });

  router.get("/template", async (req, res) => {
    if (!(await csWorkspaceFor(req, res))) return;
    res.json({ ...(await getWelcomeTemplate()), placeholders: WELCOME_PLACEHOLDERS });
  });

  router.put("/template", async (req, res) => {
    if (!(await csWorkspaceFor(req, res))) return;
    try {
      await saveWelcomeTemplate(String(req.body?.subject ?? ""), String(req.body?.body ?? ""), req.authUser!.email);
      res.json({ ...(await getWelcomeTemplate()), placeholders: WELCOME_PLACEHOLDERS });
    } catch (err) {
      fail(res, err);
    }
  });

  router.get("/:id", async (req, res) => {
    const w = await findOwned(req, res);
    if (w) res.json(viewWelcome(w));
  });

  router.patch("/:id", async (req, res) => {
    const w = await findOwned(req, res);
    if (!w) return;
    try {
      res.json(viewWelcome(await updateWelcome(w.id, req.body ?? {})));
    } catch (err) {
      fail(res, err);
    }
  });

  router.put("/:id/draft", async (req, res) => {
    const w = await findOwned(req, res);
    if (!w) return;
    try {
      res.json(viewWelcome(await editWelcomeDraft(w.id, req.body?.subject, req.body?.body, req.authUser!.email)));
    } catch (err) {
      fail(res, err);
    }
  });

  router.post("/:id/sow", upload.single("file"), async (req, res) => {
    const w = await findOwned(req, res);
    if (!w) return;
    const file = req.file;
    if (!file || !file.buffer.subarray(0, 5).toString("latin1").startsWith("%PDF")) {
      res.status(400).json({ error: "Upload the Scope of Work as a PDF." });
      return;
    }
    if (w.sentAt || w.sendingAt) {
      res.status(409).json({ error: "Already sent -- it can't be changed any more." });
      return;
    }
    const target = sowPath(uploadsDir, w.id);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, file.buffer);
    try {
      res.json(viewWelcome(await setWelcomeSow(w.id, safeSowFileName(file.originalname))));
    } catch (err) {
      fail(res, err);
    }
  });

  router.get("/:id/sow", async (req, res) => {
    const w = await findOwned(req, res);
    if (!w) return;
    const buffer = w.sowFileName ? await readFile(sowPath(uploadsDir, w.id)).catch(() => null) : null;
    if (!buffer) {
      res.status(404).json({ error: "No SOW uploaded yet." });
      return;
    }
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${w.sowFileName!.replace(/"/g, "")}"`);
    res.send(buffer);
  });

  const send = (resend: boolean) => async (req: Request, res: Response) => {
    const w = await findOwned(req, res);
    if (!w) return;
    if (resend && req.authUser!.role !== "admin") {
      res.status(403).json({ error: "Only an admin can send a welcome email again." });
      return;
    }
    if (!sendEmail) {
      res.status(503).json({ error: "Email sending isn't set up on this server." });
      return;
    }
    try {
      await approveAndSendWelcome(w.id, { approvedBy: req.authUser!.email, via: "dashboard", sendEmail, uploadsDir, resend });
      const fresh = await prisma.welcomeEmail.findUniqueOrThrow({ where: { id: w.id } });
      res.json(viewWelcome(fresh));
    } catch (err) {
      fail(res, err);
    }
  };
  router.post("/:id/approve", send(false));
  router.post("/:id/resend", send(true));

  router.delete("/:id", async (req, res) => {
    const w = await findOwned(req, res);
    if (!w) return;
    if (w.sentAt || w.sendingAt) {
      res.status(409).json({ error: "It was sent -- it stays on record." });
      return;
    }
    await prisma.welcomeEmail.delete({ where: { id: w.id } });
    await rm(sowPath(uploadsDir, w.id), { force: true });
    res.status(204).end();
  });

  return router;
}
