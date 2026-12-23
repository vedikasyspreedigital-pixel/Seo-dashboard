import { Router } from "express";
import { timingSafeEqual } from "node:crypto";
import { rankingFeed } from "../../opsHub/rankingFeed.js";

// Ops Hub's read-only copy of the ranking history (2026-12-23). NOT for people: no session cookie -- every call
// carries OPS_HUB_FEED_TOKEN as "Authorization: Bearer <token>" (the same value Ops Hub's worker has as
// SERP_CONSOLE_TOKEN). Without that env var the router answers 404 (off by default).
//   GET /api/ops-hub/ranking-runs?since=<ISO>&page=<n>   { runs, nextPage }

function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createOpsHubRouter(getToken: () => string | undefined = () => process.env.OPS_HUB_FEED_TOKEN) {
  const router = Router();

  router.use((req, res, next) => {
    const token = getToken()?.trim();
    if (!token) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    const given = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    if (!given || !sameSecret(given, token)) {
      res.status(401).json({ error: "Wrong or missing Ops Hub token." });
      return;
    }
    next();
  });

  router.get("/ranking-runs", async (req, res) => {
    const since = req.query.since === undefined ? null : new Date(String(req.query.since));
    const page = req.query.page === undefined ? 1 : Number(req.query.page);
    if ((since && Number.isNaN(since.getTime())) || !Number.isInteger(page) || page < 1 || page > 10_000) {
      res.status(400).json({ error: "since must be a date and page a whole number from 1." });
      return;
    }
    res.json(await rankingFeed(since, page));
  });

  return router;
}
