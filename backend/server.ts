import path from 'node:path';
import { createApp } from './api/app.js';
import { callDataForSeoLive, hasDataForSeoCredentials, LIVE_ENDPOINT_URL, MISSING_CREDENTIALS_MESSAGE } from './dataforseo/client.js';
import { createMockDataForSeoClient } from './dataforseo/mockClient.js';
import { createMockEmailSender } from './reporting/mockEmailSender.js';
import { createClickUpEmailSender, verifyChromiumLaunch } from './reporting/clickupEmailSender.js';
import { generateExcelPdfAttachment } from './reporting/generateExcelAttachment.js';
import { recoverStaleProcessingRows } from './worker/recoverStaleRuns.js';
import { startRunQueue } from './worker/runQueue.js';
import { startRunSlotTicker } from './scheduling/runSlots.js';
import { recoverStandardTasksOnStartup, startStandardQueue } from './worker/standardQueue.js';
import { createStandardClient } from './dataforseo/standardClient.js';
import { createMockStandardClient } from './dataforseo/mockStandardClient.js';
import { standardWorkspaceSlugs } from './dataforseo/engine.js';
import { createGotoConverter, gotoConverterEnabled, standardClientWithGotoResolution, withGotoResolution } from './dataforseo/gotoConverter.js';
import { createSerperCall, hasSerperKey, serperSelected, MISSING_SERPER_KEY_MESSAGE } from './dataforseo/serperClient.js';
import { recoverInterruptedDeliveries } from './worker/recoverInterruptedDeliveries.js';
import { createClickUpCommentPoster, createMockCommentPoster } from './domainIntel/clickupCommentPoster.js';
import { createFlikoverAhrefsFetcher, createMockAhrefsFetcher } from './domainIntel/fetchers/flikoverAhrefs.js';
import { aiProviderName } from './domainIntel/classifyIntent.js';
import { createGeminiAuditWriter } from './domainIntel/aiSeoAudit.js';
import { loadSavedAudits } from './domainIntel/auditJob.js';
import { removeExpiredReportFiles } from './domainIntel/createDomainReport.js';
import { loadSavedBundles } from './domainIntel/bundleJob.js';
import { removeOldFetchFiles } from './domainIntel/fetchJob.js';
import { pruneOldRawResponses, pruneRawResponsesWhenFull } from './dataforseo/pruneRawResponses.js';
import { promoteMissingBaselines } from './reporting/processVerifiedExcelUpload.js';
import { createGeminiGapAdvisor } from './domainIntel/gapReport.js';
import { createGooglePlannerIdeas } from './domainIntel/plannerIdeas.js';
import { googleAdsConfigured } from './reporting/keywordPlanner.js';
import { agentStatus, createAgentFetcher } from './domainIntel/agentQueue.js';
import { access } from 'node:fs/promises';

if (typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile();
  } catch {
    // .env optional if vars are already set
  }
}

// Without these, a truly unhandled error (outside any request -- e.g. a
// rejected promise nothing ever awaited) crashes the process with no trace
// beyond Node's own default stderr dump, and on some platforms no trace at
// all. Logs and keeps running rather than exiting, since a single bad
// rejection elsewhere in the process is not a reason to drop every
// in-flight request.
process.on('uncaughtException', (err) => {
  console.error('uncaughtException:', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('unhandledRejection:', reason);
});

const PORT = Number(process.env.PORT ?? 3001);

// Safety default: MOCK unless DATAFORSEO_LIVE=true is explicitly set.
// This is the actual gate on real API calls/spend, not just a convention.
const useLive = process.env.DATAFORSEO_LIVE === 'true';
// Google redirect (goto) links in every live search answer are turned into real URLs by DataForSEO's
// free converter before anything is saved or matched (gotoConverter.ts). DATAFORSEO_GOTO_CONVERTER=0 turns it off.
const useGotoConverter = useLive && gotoConverterEnabled();
const gotoConverter = createGotoConverter();
// RANK_PROVIDER=serper (2026-11-13): Serper.dev instead of DataForSEO Live while DataForSEO's Google pages are
// "poisoned" (serperClient.ts). Only with DATAFORSEO_LIVE=true -- mock mode stays mock.
const useSerper = useLive && serperSelected();
const callDataForSeo = useSerper
  ? createSerperCall()
  : useLive
    ? useGotoConverter
      ? withGotoResolution(callDataForSeoLive, gotoConverter)
      : callDataForSeoLive
    : createMockDataForSeoClient();
if (useSerper) console.log(hasSerperKey() ? 'Rank checks: SERPER (RANK_PROVIDER=serper), not DataForSEO.' : `WARNING: ${MISSING_SERPER_KEY_MESSAGE}`);
if (useGotoConverter) console.log('DataForSEO: Google redirect links are converted to real URLs (free GoTo URL converter).');

const standardWorkspaces = [...standardWorkspaceSlugs()];
if (standardWorkspaces.length) console.log(`DataForSEO: Standard (queue) method for workspace(s): ${standardWorkspaces.join(', ')}; Live for the rest.`);

if (useLive) {
  console.log('DataForSEO: LIVE mode -- real API calls will be made and billed.');
  if (!hasDataForSeoCredentials()) console.error(`WARNING: ${MISSING_CREDENTIALS_MESSAGE} Runs will be refused until they're set.`);
} else {
  console.log('DataForSEO: MOCK mode (default). Set DATAFORSEO_LIVE=true to enable real calls.');
}

// Same safety gate as DataForSEO above, for report delivery: MOCK unless
// CLICKUP_EMAIL_LIVE=true is explicitly set. Requires the one-time manual
// login (spikes/clickup-feasibility/setupSession.mjs) to already have
// produced a session file at CLICKUP_SESSION_PATH -- this does not log in
// on its own, and never will.
const useClickUp = process.env.CLICKUP_EMAIL_LIVE === 'true';

// Per-workspace ClickUp session override: a workspace with its own
// dedicated ClickUp account/login gets its own entry here (one env var
// each, named CLICKUP_SESSION_PATH_<SLUG>), produced by running
// setupSession.mjs a second time against that workspace's own ClickUp
// login (see the README's Deploy section). Any workspace NOT listed here -- "seo"
// today -- keeps using the single shared CLICKUP_SESSION_PATH below,
// completely unchanged. Purely additive: unset by default.
const sessionStatePathByWorkspace: Record<string, string> = {};
if (process.env.CLICKUP_SESSION_PATH_ADVANCED_SEO) {
  sessionStatePathByWorkspace['advanced-seo'] = process.env.CLICKUP_SESSION_PATH_ADVANCED_SEO;
}
// Welcome Onboard emails (CS workspace) -- only if CS's tasks need a different ClickUp login than the default.
if (process.env.CLICKUP_SESSION_PATH_CS) {
  sessionStatePathByWorkspace['cs'] = process.env.CLICKUP_SESSION_PATH_CS;
}

const sendEmail = useClickUp
  ? createClickUpEmailSender({
      sessionStatePath: process.env.CLICKUP_SESSION_PATH ?? path.resolve('spikes/clickup-feasibility/session/clickup-storage-state.json'),
      sessionStatePathByWorkspace,
    })
  : createMockEmailSender();

if (useClickUp) {
  console.log('Report delivery: LIVE via ClickUp -- approved reports will be sent through the ClickUp Email composer.');
  console.log(
    Object.keys(sessionStatePathByWorkspace).length > 0
      ? `ClickUp: per-workspace sessions configured for: ${Object.keys(sessionStatePathByWorkspace).join(', ')} (everything else uses the shared default session).`
      : 'ClickUp: no per-workspace sessions configured -- every workspace uses the shared default session.',
  );
} else {
  console.log('Report delivery: MOCK mode (default). Set CLICKUP_EMAIL_LIVE=true to send through ClickUp for real.');
}

// Domain Intelligence posts its reports as ClickUp COMMENTS -- a different
// composer flow from the email sender above, not yet confirmed against real
// ClickUp, so it has its own gate: MOCK unless CLICKUP_COMMENTS_LIVE=true.
// Uses the same saved session(s) as the email sender.
const useClickUpComments = process.env.CLICKUP_COMMENTS_LIVE === 'true';
const postComment = useClickUpComments
  ? createClickUpCommentPoster({
      sessionStatePath: process.env.CLICKUP_SESSION_PATH ?? path.resolve('spikes/clickup-feasibility/session/clickup-storage-state.json'),
      sessionStatePathByWorkspace,
    })
  : createMockCommentPoster();
console.log(
  useClickUpComments
    ? 'Domain Intelligence: LIVE -- reports are posted as comments on each client\'s domain-report ClickUp task.'
    : 'Domain Intelligence: MOCK posting (default). Set CLICKUP_COMMENTS_LIVE=true to post to ClickUp for real.',
);
// Domain Intelligence fetching, by DOMAIN_INTEL_FETCH_MODE:
//  - "agent": the office Chrome extension (extension/) does the export in a
//    real, signed-in Chrome; needs DOMAIN_INTEL_AGENT_TOKEN (user's choice, 2026-10-21).
//  - "playwright" (or legacy DOMAIN_INTEL_FETCH_LIVE=true): this server drives
//    a VISIBLE browser with a saved Flikover login.
//  - "mock" (default): no tool is contacted.
const fetchMode =
  process.env.DOMAIN_INTEL_FETCH_MODE === 'agent' || process.env.DOMAIN_INTEL_FETCH_MODE === 'playwright'
    ? process.env.DOMAIN_INTEL_FETCH_MODE
    : process.env.DOMAIN_INTEL_FETCH_LIVE === 'true'
      ? 'playwright'
      : 'mock';
if (fetchMode === 'agent' && !process.env.DOMAIN_INTEL_AGENT_TOKEN) {
  console.error('Domain Intelligence: DOMAIN_INTEL_FETCH_MODE=agent but DOMAIN_INTEL_AGENT_TOKEN is not set -- the extension cannot connect.');
}
const flikoverSessionPath = process.env.FLIKOVER_SESSION_PATH ?? path.resolve('spikes/domain-intel-fetch/session/flikover-storage-state.json');
// Ahrefs can stay on the server's Playwright robot (Flikover) even in agent mode:
// DOMAIN_INTEL_AHREFS_VIA=playwright. Semrush/Ubersuggest (seotooladda, behind
// Cloudflare) only work through the agent's real Chrome.
const ahrefsVia = fetchMode === 'agent' && process.env.DOMAIN_INTEL_AHREFS_VIA !== 'playwright' ? 'agent' : fetchMode;
const domainIntelFetchers = {
  ahrefs:
    ahrefsVia === 'agent'
      ? createAgentFetcher('ahrefs')
      : ahrefsVia === 'playwright'
        ? createFlikoverAhrefsFetcher({ sessionPath: flikoverSessionPath, debugDir: process.env.DOMAIN_INTEL_DEBUG_DIR })
        : createMockAhrefsFetcher({ mockFilePath: process.env.DOMAIN_INTEL_MOCK_AHREFS_FILE }),
  ...(fetchMode === 'agent' ? { semrush: createAgentFetcher('semrush'), ubersuggest: createAgentFetcher('ubersuggest') } : {}),
};
const domainIntelFetchInfo = async () => ({
  live: fetchMode !== 'mock',
  mode: fetchMode,
  // "agent": the extension asked for work recently; "playwright": a login file is saved.
  sessionSaved: fetchMode === 'agent' ? agentStatus().online : await access(flikoverSessionPath).then(() => true, () => false),
  agent: fetchMode === 'agent' ? agentStatus() : null,
});
console.log(
  fetchMode === 'agent'
    ? 'Domain Intelligence: AGENT fetching -- the office Chrome extension exports from the tools.'
    : fetchMode === 'playwright'
      ? 'Domain Intelligence: LIVE fetching -- Ahrefs via Flikover with the saved login (Playwright).'
      : 'Domain Intelligence: MOCK fetching (default). Set DOMAIN_INTEL_FETCH_MODE=agent (or playwright) to fetch for real.',
);
console.log(
  aiProviderName()
    ? `Domain Intelligence: keyword intent uses patterns, then ${aiProviderName()} for unclear keywords.`
    : 'Domain Intelligence: no GEMINI_API_KEY / ANTHROPIC_API_KEY -- keyword intent uses patterns and the tools\' labels only.',
);

// Production with a delivery gate left off is almost always a missing variable, and a mock "send" looks
// exactly like a real one (marked SENT, saved as the baseline). Said loudly; the page shows a banner too.
if (process.env.NODE_ENV === 'production') {
  const mocked = [!useLive && 'DATAFORSEO_LIVE', !useClickUp && 'CLICKUP_EMAIL_LIVE', !useClickUpComments && 'CLICKUP_COMMENTS_LIVE'].filter(Boolean);
  if (mocked.length > 0) console.error(`WARNING: production is running in TEST MODE for ${mocked.join(', ')} -- nothing is really fetched/sent for those. Set them to "true" if that's not intended.`);
}

async function start() {
  // Deploy-time environment check, not part of the send flow -- proves
  // Chromium can actually launch in THIS environment before any real user
  // clicks Approve & Send. Born from a real outage where Chromium failed
  // to launch on Railway (missing OS libraries the build never persisted
  // into the runtime image -- see nixpacks.toml) and that only surfaced
  // when a real report failed to send. Logged, never blocks startup --
  // ClickUp being broken shouldn't take down report generation, uploads,
  // or anything else the app does.
  if (useClickUp) {
    const check = await verifyChromiumLaunch();
    if (check.ok) {
      console.log(`Chromium startup check: OK -- ${check.message}`);
    } else {
      console.error(`Chromium startup check: FAILED -- ${check.message} -- ClickUp sends will fail until this is fixed.`);
    }
  }

  // Recovers any run left stuck PROCESSING by the previous process (crash,
  // OOM kill, manual restart, or a hung request killed along with it) --
  // awaited here so the DB is already consistent before the server starts
  // accepting requests; the actual resumed DataForSEO calls run in the
  // background and don't block startup.
  // Not without DataForSEO's login in live mode: resuming would hang on the first keyword. Runs wait until it's set.
  if (!useLive || hasDataForSeoCredentials()) {
    await recoverStaleProcessingRows(callDataForSeo);
    // Runs waiting in the run queue carry on, in order (worker/runQueue.ts).
    startRunQueue(callDataForSeo);
    // Booked run slots: the reminder at each slot's time, and repeating slots moving to their next date.
    startRunSlotTicker();
    // Standard runs (workspaces in DATAFORSEO_STANDARD_WORKSPACES): searches still waiting at
    // DataForSEO carry on; the queue's timer keeps submitting and collecting from here.
    await recoverStandardTasksOnStartup();
    startStandardQueue(
      useLive ? (useGotoConverter ? standardClientWithGotoResolution(createStandardClient(), gotoConverter) : createStandardClient()) : createMockStandardClient(),
    );
  }
  // Report emails / Domain Intelligence comments cut off mid-send: retryable, with "check ClickUp first".
  await recoverInterruptedDeliveries();
  await loadSavedAudits();
  await loadSavedBundles();
  // Keyword exports fetched before this restart can't be used any more -- removed after a day, as always.
  await removeOldFetchFiles().catch((err) => console.error('[domainIntel] removing old fetched exports failed:', err));
  // Domain Intelligence report files go 10 days after posting (they're in the ClickUp comment).
  const removeExpired = () => removeExpiredReportFiles().catch((err) => console.error('[domainIntel] removing expired report files failed:', err));
  void removeExpired();
  setInterval(removeExpired, 6 * 60 * 60 * 1000).unref();
  // A sent report whose baseline save failed gets it now, and again every hour until it works.
  const promoteMissing = () => promoteMissingBaselines().catch((err) => console.error('[reports] checking for missing baselines failed:', err));
  void promoteMissing();
  setInterval(promoteMissing, 60 * 60 * 1000).unref();
  // DataForSEO's raw answers are kept 40 days (the ranks stay) -- checked at start and once a day.
  // When the database is over RAW_RESPONSE_DB_LIMIT_GB (default 3 GB), only the last 7 days are kept.
  const pruneRaw = async () => {
    await pruneOldRawResponses().catch((err) => console.error('[dataforseo] emptying old raw answers failed:', err));
    await pruneRawResponsesWhenFull().catch((err) => console.error('[dataforseo] database-size check failed:', err));
  };
  void pruneRaw();
  setInterval(pruneRaw, 24 * 60 * 60 * 1000).unref();

  const app = createApp(callDataForSeo, useLive ? 'live' : 'mock', useLive ? LIVE_ENDPOINT_URL : undefined, {
    sendEmail,
    generateExcelAttachment: generateExcelPdfAttachment,
  }, {
    postComment,
    fetchers: domainIntelFetchers,
    fetchInfo: domainIntelFetchInfo,
    // Report PDFs only exist through the office Chrome agent.
    auditFetchers: fetchMode === 'agent' ? { siteaudit: createAgentFetcher('siteaudit'), woorank: createAgentFetcher('woorank') } : {},
    competitorFetcher: fetchMode === 'agent' ? createAgentFetcher('competitors') : undefined,
    gapAdvisor: process.env.GEMINI_API_KEY ? createGeminiGapAdvisor(process.env.GEMINI_API_KEY) : null,
    // The keyword report's 4th section, Google Keyword Planner (2026-11-27) -- only with the Google Ads variables set.
    plannerIdeas: googleAdsConfigured() ? createGooglePlannerIdeas() : null,
    aiAuditWriter: process.env.GEMINI_API_KEY ? createGeminiAuditWriter(process.env.GEMINI_API_KEY) : null,
  });
  app.listen(PORT, () => {
    console.log(`API listening on http://localhost:${PORT}`);
  });
}

start();
