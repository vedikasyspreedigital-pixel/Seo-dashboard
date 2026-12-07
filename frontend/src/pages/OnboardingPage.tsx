import { useCallback, useEffect, useMemo, useState } from 'react';
import { AppShell } from '../components/layout/AppShell';
import { PageHeader, PageTitle } from '../components/layout/PageHeader';
import { Card } from '../components/ui/Card';
import { Button } from '../components/ui/Button';
import { Modal } from '../components/ui/Modal';
import { FormField } from '../components/ui/FormField';
import { TextInput, Textarea } from '../components/ui/TextInput';
import { Spinner } from '../components/ui/Spinner';
import { InlineError } from '../components/ui/InlineError';
import { AlertPanel } from '../components/ui/AlertPanel';
import { EmptyState } from '../components/ui/EmptyState';
import { PencilIcon, PlusIcon, TrashIcon } from '../components/ui/icons';
import { useSession } from '../context/SessionContext';
import {
  approveWelcomeEmail,
  createWelcomeEmail,
  deleteWelcomeEmail,
  editWelcomeDraft,
  getWelcomeEmails,
  getWelcomeSowUrl,
  getWelcomeTemplate,
  saveWelcomeTemplate,
  updateWelcomeEmail,
  uploadWelcomeSow,
} from '../api/client';
import type { WelcomeEmailRecord, WelcomeInput, WelcomeStatus, WelcomeTemplate } from '../api/types';

const STATUS: Record<WelcomeStatus, { label: string; tone: string }> = {
  INCOMPLETE: { label: 'Needs details', tone: 'bg-[var(--color-surface-3)] text-[var(--color-ink-muted)]' },
  PENDING_APPROVAL: { label: 'Pending approval', tone: 'bg-amber-500/15 text-amber-300' },
  SENDING: { label: 'Sending…', tone: 'bg-sky-500/15 text-sky-300' },
  SENT: { label: 'Sent', tone: 'bg-emerald-500/15 text-emerald-300' },
};

const FILTERS = [
  { key: 'open', label: 'To do' },
  { key: 'sent', label: 'Sent' },
  { key: 'all', label: 'All' },
] as const;

function fmt(iso: string | null) {
  return iso ? new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '';
}

function StatusPill({ w }: { w: WelcomeEmailRecord }) {
  const s = STATUS[w.status];
  return <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${s.tone}`}>{s.label}</span>;
}

interface FormState {
  clientName: string;
  projectName: string;
  clickupTask: string;
  to: string;
  cc: string;
  scopeSummary: string;
  timeline: string;
  projectManager: string;
  pointOfContact: string;
  slots: [string, string, string];
}

const emptyForm: FormState = { clientName: '', projectName: '', clickupTask: '', to: '', cc: '', scopeSummary: '', timeline: '', projectManager: '', pointOfContact: '', slots: ['', '', ''] };

function formFrom(w: WelcomeEmailRecord): FormState {
  const s = w.kickoffSlots;
  return {
    clientName: w.clientName,
    projectName: w.projectName ?? '',
    clickupTask: w.clickupTaskUrl ?? '',
    to: w.to.join(', '),
    cc: w.cc.join(', '),
    scopeSummary: w.scopeSummary ?? '',
    timeline: w.timeline ?? '',
    projectManager: w.projectManager ?? '',
    pointOfContact: w.pointOfContact ?? '',
    slots: [s[0] ?? '', s[1] ?? '', s[2] ?? ''],
  };
}

function inputFrom(f: FormState): WelcomeInput {
  return {
    clientName: f.clientName,
    projectName: f.projectName,
    clickupTask: f.clickupTask,
    to: f.to,
    cc: f.cc,
    scopeSummary: f.scopeSummary,
    timeline: f.timeline,
    projectManager: f.projectManager,
    pointOfContact: f.pointOfContact,
    kickoffSlots: f.slots.filter((s) => s.trim()),
  };
}

function DetailsFields({ form, setForm }: { form: FormState; setForm: (f: FormState) => void }) {
  const set = (k: keyof FormState) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value });
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <FormField label="Client name" htmlFor="w-client">
        <TextInput id="w-client" value={form.clientName} onChange={set('clientName')} placeholder="Nutra Novel" />
      </FormField>
      <FormField label="Project" htmlFor="w-project">
        <TextInput id="w-project" value={form.projectName} onChange={set('projectName')} placeholder="Wix Studio Website Redesign" />
      </FormField>
      <div className="sm:col-span-2">
        <FormField label="ClickUp task (Welcome Onboard list) — the email is sent from this task" htmlFor="w-task">
          <TextInput id="w-task" value={form.clickupTask} onChange={set('clickupTask')} placeholder="https://app.clickup.com/t/…" />
        </FormField>
      </div>
      <FormField label="To (client emails)" htmlFor="w-to">
        <TextInput id="w-to" value={form.to} onChange={set('to')} placeholder="name@client.com, …" />
      </FormField>
      <FormField label="CC (project manager)" htmlFor="w-cc">
        <TextInput id="w-cc" value={form.cc} onChange={set('cc')} placeholder="pm@syspree.com" />
      </FormField>
      <FormField label="Project manager (name in the email)" htmlFor="w-pm">
        <TextInput id="w-pm" value={form.projectManager} onChange={set('projectManager')} placeholder="Aayushi" />
      </FormField>
      <FormField label="Point of contact at SySpree (name, email/phone)" htmlFor="w-poc">
        <TextInput id="w-poc" value={form.pointOfContact} onChange={set('pointOfContact')} placeholder="Caahill – caahill@syspree.com, +91 …" />
      </FormField>
      <FormField label="Timeline" htmlFor="w-timeline">
        <TextInput id="w-timeline" value={form.timeline} onChange={set('timeline')} placeholder="8 weeks" />
      </FormField>
      <div className="sm:col-span-2">
        <FormField label="Scope summary (services, deliverables)" htmlFor="w-scope">
          <Textarea id="w-scope" rows={4} value={form.scopeSummary} onChange={set('scopeSummary')} placeholder={'- Shopify website design and build\n- Subscription app set-up'} />
        </FormField>
      </div>
      <div className="sm:col-span-2">
        <p className="mb-1.5 text-xs font-medium text-[var(--color-ink-muted)]">Kickoff meeting — 3 time options</p>
        <div className="grid gap-2 sm:grid-cols-3">
          {form.slots.map((v, i) => (
            <TextInput
              key={i}
              aria-label={`Kickoff option ${i + 1}`}
              value={v}
              onChange={(e) => {
                const slots = [...form.slots] as FormState['slots'];
                slots[i] = e.target.value;
                setForm({ ...form, slots });
              }}
              placeholder={['Mon 9 Dec, 11 AM IST', 'Tue 10 Dec, 3 PM IST', 'Wed 11 Dec, 12 PM IST'][i]}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

function WelcomeEditor({ w, isAdmin, onChange, onClose }: { w: WelcomeEmailRecord; isAdmin: boolean; onChange: (w: WelcomeEmailRecord | null) => void; onClose: () => void }) {
  const [form, setForm] = useState<FormState>(() => formFrom(w));
  const [subject, setSubject] = useState(w.subject ?? '');
  const [body, setBody] = useState(w.body ?? '');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmSend, setConfirmSend] = useState(false);
  const sent = Boolean(w.sentAt);
  const locked = sent || w.status === 'SENDING';
  const draftChanged = subject !== (w.subject ?? '') || body !== (w.body ?? '');

  const run = async (label: string, fn: () => Promise<WelcomeEmailRecord | null>) => {
    setBusy(label);
    setError(null);
    try {
      onChange(await fn());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-5">
      {w.sendError && !sent && (
        <AlertPanel tone="warning">
          <p className="text-sm">Last send failed ({fmt(w.sendErrorAt)}): {w.sendError}</p>
        </AlertPanel>
      )}
      {sent && (
        <AlertPanel tone="info">
          <p className="text-sm">
            Sent {fmt(w.sentAt)} to {w.sentTo.join(', ')}
            {w.sentCc.length ? ` (cc ${w.sentCc.join(', ')})` : ''} — approved by {w.approvedBy}.
          </p>
          {w.clientRepliedAt && <p className="mt-2 text-sm">Client replied {fmt(w.clientRepliedAt)}: “{w.clientReplyText}”</p>}
        </AlertPanel>
      )}

      <section>
        <h3 className="mb-3 text-sm font-semibold">Details</h3>
        <fieldset disabled={locked} className="disabled:opacity-70">
          <DetailsFields form={form} setForm={setForm} />
        </fieldset>
        {!locked && (
          <div className="mt-3 flex justify-end">
            <Button variant="secondary" disabled={busy !== null} onClick={() => run('save', () => updateWelcomeEmail(w.id, inputFrom(form)))}>
              {busy === 'save' ? <Spinner /> : 'Save details'}
            </Button>
          </div>
        )}
      </section>

      <section>
        <h3 className="mb-2 text-sm font-semibold">Scope of Work PDF (attached to the email)</h3>
        <div className="flex flex-wrap items-center gap-3 text-sm">
          {w.sowFileName ? (
            <a className="text-brand-300 underline" href={getWelcomeSowUrl(w.id)}>
              {w.sowFileName}
            </a>
          ) : (
            <span className="text-[var(--color-ink-muted)]">Not uploaded yet</span>
          )}
          {!locked && (
            <label className="cursor-pointer rounded-full border border-[var(--color-border)] px-3 py-1 text-xs hover:bg-overlay/[0.04]">
              {busy === 'sow' ? 'Uploading…' : w.sowFileName ? 'Replace PDF' : 'Upload PDF'}
              <input
                type="file"
                accept="application/pdf,.pdf"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (file) void run('sow', () => uploadWelcomeSow(w.id, file));
                }}
              />
            </label>
          )}
        </div>
      </section>

      <section>
        <div className="mb-2 flex items-center justify-between">
          <h3 className="text-sm font-semibold">Email</h3>
          {w.draftEditedBy && !locked && <span className="text-xs text-[var(--color-ink-muted)]">Edited by hand ({w.draftEditedBy})</span>}
        </div>
        {w.missing.length > 0 ? (
          <AlertPanel tone="warning">
            <p className="text-sm">No draft yet — missing: {w.missing.join(', ')}.</p>
          </AlertPanel>
        ) : (
          <div className="space-y-3">
            <TextInput aria-label="Subject" value={subject} disabled={locked} onChange={(e) => setSubject(e.target.value)} />
            {locked ? (
              <div aria-label="Body" className="whitespace-pre-wrap rounded-xl border border-[var(--color-border)] bg-overlay/[0.02] px-4 py-3 text-sm leading-relaxed">
                {body}
              </div>
            ) : (
              <Textarea aria-label="Body" rows={14} value={body} onChange={(e) => setBody(e.target.value)} />
            )}
            {!locked && (
              <div className="flex flex-wrap justify-end gap-2">
                {w.draftEditedBy && (
                  <Button variant="ghost" disabled={busy !== null} onClick={() => run('reset', () => editWelcomeDraft(w.id, '', ''))}>
                    Back to template
                  </Button>
                )}
                <Button variant="secondary" disabled={busy !== null || !draftChanged} onClick={() => run('draft', () => editWelcomeDraft(w.id, subject, body))}>
                  {busy === 'draft' ? <Spinner /> : 'Save email text'}
                </Button>
              </div>
            )}
          </div>
        )}
      </section>

      <InlineError message={error} />

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--color-border)] pt-4">
        {!sent && w.status !== 'SENDING' ? (
          <Button
            variant="danger"
            disabled={busy !== null}
            onClick={() => {
              if (window.confirm(`Remove ${w.clientName}'s welcome email? It was never sent.`)) void run('delete', async () => (await deleteWelcomeEmail(w.id), null)).then(onClose);
            }}
          >
            <TrashIcon className="h-4 w-4" /> Remove
          </Button>
        ) : (
          <span />
        )}
        {w.status === 'PENDING_APPROVAL' && (
          confirmSend ? (
            <div className="flex items-center gap-2">
              <span className="text-sm">Send to {w.to.join(', ')} through ClickUp?</span>
              <Button variant="ghost" onClick={() => setConfirmSend(false)}>
                Cancel
              </Button>
              <Button disabled={busy !== null || draftChanged} onClick={() => run('send', () => approveWelcomeEmail(w.id))}>
                {busy === 'send' ? <Spinner /> : 'Yes, send'}
              </Button>
            </div>
          ) : (
            <Button disabled={busy !== null || draftChanged} title={draftChanged ? 'Save the email text first' : undefined} onClick={() => setConfirmSend(true)}>
              Approve &amp; Send
            </Button>
          )
        )}
        {sent && isAdmin && (
          <Button
            variant="secondary"
            disabled={busy !== null}
            onClick={() => {
              if (window.confirm(`Send ${w.clientName}'s welcome email AGAIN? They already got it on ${fmt(w.sentAt)}.`)) void run('send', () => approveWelcomeEmail(w.id, true));
            }}
          >
            {busy === 'send' ? <Spinner /> : 'Send again (admin)'}
          </Button>
        )}
        {sent && !isAdmin && (
          <Button variant="secondary" onClick={onClose}>
            Close
          </Button>
        )}
      </div>
    </div>
  );
}

function TemplateEditor({ onClose }: { onClose: () => void }) {
  const [tpl, setTpl] = useState<WelcomeTemplate | null>(null);
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    getWelcomeTemplate()
      .then((t) => {
        setTpl(t);
        setSubject(t.subject);
        setBody(t.body);
      })
      .catch((e: Error) => setError(e.message));
  }, []);

  if (!tpl) return error ? <InlineError message={error} /> : <Spinner />;
  return (
    <div className="space-y-3">
      <p className="text-sm text-[var(--color-ink-muted)]">
        Fill-ins: {tpl.placeholders.map((p) => `{${p}}`).join(' ')}. Drafts nobody edited by hand switch to the new wording when you save.
        {tpl.isDefault ? ' (This is the stand-in wording — paste your real welcome email here.)' : tpl.updatedBy ? ` Last saved by ${tpl.updatedBy}.` : ''}
      </p>
      <TextInput aria-label="Template subject" value={subject} onChange={(e) => setSubject(e.target.value)} />
      <Textarea aria-label="Template body" rows={18} value={body} onChange={(e) => setBody(e.target.value)} />
      <InlineError message={error} />
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button
          disabled={saving}
          onClick={async () => {
            setSaving(true);
            setError(null);
            try {
              await saveWelcomeTemplate(subject, body);
              onClose();
            } catch (e) {
              setError((e as Error).message);
            } finally {
              setSaving(false);
            }
          }}
        >
          {saving ? <Spinner /> : 'Save template'}
        </Button>
      </div>
    </div>
  );
}

/**
 * Onboarding (2026-12-04): the CS team's Welcome Onboard emails. Add the new client with their ClickUp task
 * (Welcome Onboard list), fill in the scope and kickoff options, upload the SOW PDF -> the email is drafted
 * from the template -> Approve & Send (or "ok" on WhatsApp) sends it once through the ClickUp task.
 */
export function OnboardingPage() {
  const { user } = useSession();
  const [rows, setRows] = useState<WelcomeEmailRecord[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filter, setFilter] = useState<(typeof FILTERS)[number]['key']>('open');
  const [openId, setOpenId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [addForm, setAddForm] = useState<FormState>(emptyForm);
  const [addError, setAddError] = useState<string | null>(null);
  const [addBusy, setAddBusy] = useState(false);
  const [editingTemplate, setEditingTemplate] = useState(false);

  const load = useCallback(() => {
    getWelcomeEmails()
      .then((r) => {
        setRows(r);
        setLoadError(null);
      })
      .catch((e: Error) => setLoadError(e.message));
  }, []);
  useEffect(() => {
    load();
    const t = window.setInterval(load, 30_000);
    return () => window.clearInterval(t);
  }, [load]);

  const shown = useMemo(
    () => (rows ?? []).filter((w) => (filter === 'all' ? true : filter === 'sent' ? Boolean(w.sentAt) : !w.sentAt)),
    [rows, filter],
  );
  const pending = (rows ?? []).filter((w) => w.status === 'PENDING_APPROVAL').length;
  const open = rows?.find((w) => w.id === openId) ?? null;

  const replace = (w: WelcomeEmailRecord | null) => {
    if (!w) {
      setRows((r) => (r ?? []).filter((x) => x.id !== openId));
      return;
    }
    setRows((r) => (r ?? []).map((x) => (x.id === w.id ? w : x)));
  };

  return (
    <AppShell hideClientPicker>
      <PageHeader
        breadcrumbs={[{ label: 'Onboarding' }]}
        action={
          <div className="flex gap-2">
            <Button variant="secondary" onClick={() => setEditingTemplate(true)}>
              <PencilIcon className="h-4 w-4" /> Welcome template
            </Button>
            <Button
              onClick={() => {
                setAddForm(emptyForm);
                setAddError(null);
                setAdding(true);
              }}
            >
              <PlusIcon className="h-4 w-4" /> New client
            </Button>
          </div>
        }
      />
      <PageTitle title="Welcome Onboard emails" subtitle={pending ? `${pending} waiting for approval` : 'Sent from each client’s ClickUp task, once, after approval'} />

      <div className="mt-6 flex gap-2">
        {FILTERS.map((f) => (
          <button
            key={f.key}
            type="button"
            onClick={() => setFilter(f.key)}
            className={`rounded-full px-3 py-1 text-sm ${filter === f.key ? 'bg-brand-500 text-white' : 'bg-overlay/[0.04] text-[var(--color-ink-muted)] hover:text-[var(--color-ink)]'}`}
          >
            {f.label}
          </button>
        ))}
      </div>

      <div className="mt-4 space-y-3">
        {loadError && <InlineError message={loadError} />}
        {!rows && !loadError && <Spinner />}
        {rows && shown.length === 0 && (
          <EmptyState label={filter === 'sent' ? 'No welcome emails sent yet' : 'Nothing to do'} hint="Add a new client to draft their welcome email." />
        )}
        {shown.map((w) => (
          <Card key={w.id} className="overflow-hidden">
            <button type="button" onClick={() => setOpenId(w.id)} className="flex w-full flex-wrap items-center justify-between gap-3 px-5 py-4 text-left transition-colors hover:bg-overlay/[0.03]">
              <div className="min-w-0">
                <p className="font-medium">
                  {w.clientName}
                  {w.projectName ? <span className="text-[var(--color-ink-muted)]"> · {w.projectName}</span> : null}
                </p>
                <p className="mt-0.5 truncate text-xs text-[var(--color-ink-muted)]">
                  {w.sentAt
                    ? `Sent ${fmt(w.sentAt)} · approved by ${w.approvedBy}${w.clientRepliedAt ? ' · client replied' : ''}`
                    : w.missing.length
                      ? `Missing: ${w.missing.join(', ')}`
                      : w.sendError
                        ? `Last send failed: ${w.sendError}`
                        : `To ${w.to.join(', ')}`}
                </p>
              </div>
              <StatusPill w={w} />
            </button>
          </Card>
        ))}
      </div>

      <Modal open={Boolean(open)} onClose={() => setOpenId(null)} title={open ? `Welcome email — ${open.clientName}` : ''} wide>
        {open && <WelcomeEditor key={`${open.id}:${open.updatedAt}`} w={open} isAdmin={user?.role === 'admin'} onChange={replace} onClose={() => setOpenId(null)} />}
      </Modal>

      <Modal open={adding} onClose={() => setAdding(false)} title="New client — welcome email" wide>
        <div className="space-y-4">
          <p className="text-sm text-[var(--color-ink-muted)]">Fill in what you have; the draft appears once everything (and the SOW PDF) is there.</p>
          <DetailsFields form={addForm} setForm={setAddForm} />
          <InlineError message={addError} />
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setAdding(false)}>
              Cancel
            </Button>
            <Button
              disabled={addBusy || !addForm.clientName.trim()}
              onClick={async () => {
                setAddBusy(true);
                setAddError(null);
                try {
                  const w = await createWelcomeEmail(inputFrom(addForm));
                  setRows((r) => [w, ...(r ?? [])]);
                  setAdding(false);
                  setOpenId(w.id);
                } catch (e) {
                  setAddError((e as Error).message);
                } finally {
                  setAddBusy(false);
                }
              }}
            >
              {addBusy ? <Spinner /> : 'Add client'}
            </Button>
          </div>
        </div>
      </Modal>

      <Modal open={editingTemplate} onClose={() => setEditingTemplate(false)} title="Welcome email template" wide>
        {editingTemplate && (
          <TemplateEditor
            onClose={() => {
              setEditingTemplate(false);
              load();
            }}
          />
        )}
      </Modal>
    </AppShell>
  );
}
