import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { AppShell } from '../../components/layout/AppShell';
import { PageHeader, PageTitle } from '../../components/layout/PageHeader';
import { Button } from '../../components/ui/Button';
import { Spinner } from '../../components/ui/Spinner';
import { ReportWorkingCard } from '../../components/report/ReportWorkingCard';
import { ReportLoadFailed } from '../../components/report/ReportLoadFailed';
import { ReportErrorBanner } from '../../components/report/ReportErrorBanner';
import { EmailDraftEditor, type PendingDraft } from '../../components/report/EmailDraftEditor';
import { DraftChangesList } from '../../components/report/DraftChangesList';
import { Modal } from '../../components/ui/Modal';
import { EmailTemplateToggle } from '../../components/report/EmailTemplateToggle';
import { ExtraAttachmentsCard } from '../../components/report/ExtraAttachmentsCard';
import { Badge } from '../../components/ui/Badge';
import { AlertPanel } from '../../components/ui/AlertPanel';
import { resumeRouteForStatus } from '../../components/report/reportFlowRoute';
import { canRegenerate, canApproveOrReject, isDraftEditable } from '../../components/report/reportStatus';
import { backToDraft, getReport, regenerateEmailDraft, rejectReport, setEmailVariant, updateReportDraft, type UpdateReportDraftInput } from '../../api/client';
import type { EmailVariant, RankingReport } from '../../api/types';

export function EmailDraftPage() {
  const { reportId } = useParams<{ reportId: string }>();
  const navigate = useNavigate();
  const [report, setReportState] = useState<RankingReport | null>(null);
  // Edits answer with the bare report row (no client / send history) -- keep the ones already loaded, so the
  // consolidated-report option (it reads report.client) doesn't vanish after e.g. removing an attachment.
  const setReport = (next: RankingReport | null) =>
    setReportState((prev) => (next && prev && prev.id === next.id ? { ...next, client: next.client ?? prev.client, sends: next.sends ?? prev.sends } : next));
  const [busy, setBusy] = useState(false);
  // Save Changes gets its own in-flight flag (in addition to the shared
  // `busy` used to keep Save/Regenerate/Reject mutually exclusive) so its
  // button label reflects THIS action specifically, not whichever of the
  // three happens to be running.
  const [savingDraft, setSavingDraft] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  // Edits typed but not saved, and whether the "you haven't saved" check before Send is open.
  const [pending, setPending] = useState<PendingDraft | null>(null);
  const [confirmLeave, setConfirmLeave] = useState(false);

  // Refreshing or closing the tab with unsaved edits asks first (the browser shows its own message).
  useEffect(() => {
    if (!pending) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [pending]);

  useEffect(() => {
    if (!reportId) return;
    // Guarded on the initial fetch only -- not re-run on every local state
    // update from Save/Regenerate/Reject below, so a Regenerate failure
    // (which leaves emailSubject null, same as "no draft yet") never yanks
    // the user off the page they're actively looking at.
    getReport(reportId)
      .then((r) => {
        const hasDraft = Boolean(r.clientPdfPath) && (Boolean(r.emailSubject) || r.status === 'EMAIL_DRAFT_FAILED');
        if (!hasDraft) {
          navigate(resumeRouteForStatus(reportId, r.status), { replace: true });
          return;
        }
        setReport(r);
      })
      .catch((err: Error) => setLoadError(err.message || 'Something went wrong.'));
  }, [reportId, loadAttempt]);

  async function refresh() {
    if (!reportId) return;
    const updated = await getReport(reportId);
    setReport(updated);
    return updated;
  }

  // Returns whether the save went through, so "Save and continue" only moves on after a real save.
  async function handleSave(edits: UpdateReportDraftInput): Promise<boolean> {
    if (!reportId || busy) return false; // guard against double-clicks/duplicate requests
    setBusy(true);
    setSavingDraft(true);
    setError(null);
    setJustSaved(false);
    try {
      // The actual persistence: PATCH /api/reports/:id -> updateReportDraft
      // -> prisma.rankingReport.update. setReport(updated) below replaces
      // local state with exactly what the backend just confirmed it wrote
      // -- not merely echoing back the form values -- so a refresh or
      // re-navigation to this page reads the same persisted values back
      // from GET /api/reports/:id.
      const updated = await updateReportDraft(reportId, edits);
      setReport(updated);
      setJustSaved(true);
      return true;
    } catch (err) {
      // Deliberately do NOT touch `report` here -- EmailDraftEditor's form
      // state stays exactly as the user left it (it only resyncs from
      // `report`, which is untouched on failure), so a failed save never
      // loses the user's edits and never shows a false "Saved".
      setError((err as Error).message);
      return false;
    } finally {
      setBusy(false);
      setSavingDraft(false);
    }
  }

  // Preview Send: the email is sent as SAVED, so unsaved edits get a check first.
  function handlePreviewSend() {
    if (busy) return;
    if (pending) {
      setConfirmLeave(true);
      return;
    }
    navigate(`/reports/${reportId}/send`);
  }

  async function handleSaveAndContinue() {
    if (!pending?.edits) return;
    setConfirmLeave(false);
    if (await handleSave(pending.edits)) navigate(`/reports/${reportId}/send`);
  }

  async function handleRegenerate() {
    if (!reportId || busy || !report || !canRegenerate(report.status)) return;
    setBusy(true);
    setError(null);
    setJustSaved(false); // a different action ran -- any prior "Saved" label is stale
    try {
      const result = await regenerateEmailDraft(reportId);
      await refresh();
      if (result.outcome !== 'SUCCESS') {
        setError(`Regenerate failed (${result.outcome}).`);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function handleTemplateChange(variant: EmailVariant) {
    if (!reportId || busy || !report) return;
    const label = variant === 'ga' ? 'Google Analytics' : 'Regular';
    if (!window.confirm(`Switch to the ${label} email? The email body will be replaced by the ${label} template -- the subject, recipients and CC stay as they are. Unsaved changes to the body will be lost.`)) return;
    setBusy(true);
    setError(null);
    setJustSaved(false);
    try {
      setReport(await setEmailVariant(reportId, variant));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function handleReject() {
    if (!reportId || busy || !report || !canApproveOrReject(report.status)) return;
    setBusy(true);
    setError(null);
    setJustSaved(false);
    try {
      await rejectReport(reportId);
      navigate(`/reports/${reportId}/send`);
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  // Approved but never sent (the send failed or was interrupted): everything is locked until it goes back to draft.
  async function handleBackToDraft() {
    if (!reportId || busy || report?.status !== 'APPROVED') return;
    if (!window.confirm('Move this report back to draft?\n\nYou can then change the attachments and the email, and approve it again. Nothing is sent.')) return;
    setBusy(true);
    setError(null);
    try {
      setReport(await backToDraft(reportId));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (!report) {
    return (
      <AppShell>
        {loadError ? <ReportLoadFailed message={loadError} onRetry={() => setLoadAttempt((n) => n + 1)} /> : <ReportWorkingCard label="Loading..." />}
      </AppShell>
    );
  }

  return (
    <AppShell>
      <PageHeader
        breadcrumbs={[{ label: '← Back to Report Preview', to: `/reports/${reportId}/preview` }, { label: 'Email Draft' }]}
        action={
          <Button disabled={busy} onClick={handlePreviewSend}>
            Preview Send &rarr;
          </Button>
        }
      />

      <div className="mt-6 flex items-center gap-3">
        <PageTitle title="Email Draft" />
        <Badge tone="neutral" className="mt-6">
          Template &middot; Editable
        </Badge>
      </div>

      {error && (
        <div className="mt-4">
          <ReportErrorBanner message={error} />
        </div>
      )}

      <div className="mt-6">
        <EmailTemplateToggle value={report.emailVariant ?? 'regular'} onChange={(v) => void handleTemplateChange(v)} disabled={busy || !isDraftEditable(report.status)} />
      </div>

      <div className="mt-4">
        <EmailDraftEditor
          report={report}
          onSave={handleSave}
          saving={savingDraft}
          disabled={busy}
          justSaved={justSaved}
          onPendingChange={setPending}
        />
      </div>

      {report.status === 'APPROVED' && (
        <AlertPanel tone="warning" className="mt-4 flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-amber-300">
            This report is approved but wasn't sent, so the email and attachments are locked. Move it back to draft to change them.
          </p>
          <Button variant="secondary" disabled={busy} onClick={() => void handleBackToDraft()}>
            {busy && <Spinner />}
            Back to draft
          </Button>
        </AlertPanel>
      )}

      <div className="mt-4">
        <ExtraAttachmentsCard report={report} editable={isDraftEditable(report.status) && !busy} onChange={setReport} />
      </div>

      {(canRegenerate(report.status) || canApproveOrReject(report.status)) && (
        <div className="mt-4 flex items-center gap-3">
          {canRegenerate(report.status) && (
            <Button variant="secondary" disabled={busy} onClick={handleRegenerate}>
              {busy && <Spinner />}
              Regenerate Draft
            </Button>
          )}
          {canApproveOrReject(report.status) && (
            <Button variant="danger" disabled={busy} onClick={handleReject}>
              Reject
            </Button>
          )}
        </div>
      )}

      <Modal
        open={confirmLeave && pending !== null}
        onClose={() => setConfirmLeave(false)}
        title="You haven't saved your changes"
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmLeave(false)}>
              Keep editing
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                setConfirmLeave(false);
                navigate(`/reports/${reportId}/send`);
              }}
            >
              Continue without saving
            </Button>
            <Button disabled={!pending?.edits} onClick={() => void handleSaveAndContinue()}>
              Save and continue
            </Button>
          </>
        }
      >
        <p className="text-sm text-[var(--color-ink-muted)]">
          The email is sent as last saved. These changes are <strong>not</strong> saved yet, so they won't be in the email unless you save them:
        </p>
        <div className="mt-4">
          {pending && pending.changes.length > 0 ? (
            <DraftChangesList changes={pending.changes} />
          ) : (
            <p className="text-sm text-[var(--color-ink-muted)]">Only spacing/formatting changes in the address fields.</p>
          )}
        </div>
        {pending && !pending.edits && (
          <p className="mt-4 text-sm text-amber-300">These changes can't be saved as they are (e.g. an invalid email address or an empty subject). Keep editing to fix them.</p>
        )}
      </Modal>
    </AppShell>
  );
}
