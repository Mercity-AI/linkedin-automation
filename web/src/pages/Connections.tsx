import { AnimatePresence, motion } from 'motion/react';
import { Check, Copy, KeyRound, Plus, Unplug } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { PageBody, PageHeader } from '@/components/Layout';
import { Button } from '@/components/ui/button';
import { ConfirmDialog, Dialog, DialogContent } from '@/components/ui/dialog';
import { Field, Input } from '@/components/ui/input';
import { Tooltip } from '@/components/ui/menu';
import { Empty, Pill, Skeleton } from '@/components/ui/misc';
import { AppMark, ClaudeMark } from '@/components/via';
import type { Connection } from '@/lib/api';
import { useConnections, useCreateToken, useDeleteConnection } from '@/lib/queries';
import { cn, fmtDateTime, fmtWhenInline, plural } from '@/lib/utils';

function useCopy() {
  const [copied, setCopied] = useState<string | null>(null);
  return {
    copied,
    copy: async (key: string, text: string) => {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      setTimeout(() => setCopied((c) => (c === key ? null : c)), 1600);
    },
  };
}

/** A value to copy: the MCP URL, a command, a token. */
function CopyField({ value, id, copy, mono = true, className }: { value: string; id: string; copy: ReturnType<typeof useCopy>; mono?: boolean; className?: string }) {
  const done = copy.copied === id;
  return (
    <div className={cn('flex min-w-0 items-center gap-1 rounded-lg border border-line bg-bg-subtle py-1 pl-3 pr-1', className)}>
      <code className={cn('min-w-0 flex-1 overflow-x-auto whitespace-nowrap py-1 text-[12.5px] text-ink scrollbar-thin [font-variant-ligatures:none]', !mono && 'font-sans')}>{value}</code>
      <Tooltip content={done ? 'Copied' : 'Copy'}>
        <Button variant="ghost" size="icon-sm" aria-label="Copy" onClick={() => copy.copy(id, value)}>
          <AnimatePresence mode="wait" initial={false}>
            <motion.span key={done ? 'y' : 'n'} initial={{ opacity: 0, scale: 0.8 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.8 }} transition={{ duration: 0.12 }}>
              {done ? <Check className="size-3.5 text-positive" /> : <Copy className="size-3.5" />}
            </motion.span>
          </AnimatePresence>
        </Button>
      </Tooltip>
    </div>
  );
}

function Step({ n, children }: { n: number; children: ReactNode }) {
  return (
    <li className="flex gap-3">
      <span className="mt-px grid size-5 shrink-0 place-items-center rounded-full bg-surface-2 text-[11px] font-semibold tabular text-ink-2">{n}</span>
      <div className="min-w-0 flex-1 text-[13px] leading-relaxed text-ink-2">{children}</div>
    </li>
  );
}

function Section({ title, sub, actions, children }: { title: string; sub?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-2xl border border-line bg-surface">
      <div className="flex flex-wrap items-start justify-between gap-3 px-5 pt-4">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold">{title}</h2>
          {sub && <p className="mt-0.5 text-[13px] leading-relaxed text-ink-3">{sub}</p>}
        </div>
        {actions}
      </div>
      <div className="px-5 pb-5 pt-4">{children}</div>
    </section>
  );
}

function ConnectionRow({ c }: { c: Connection }) {
  const del = useDeleteConnection();
  const [confirm, setConfirm] = useState(false);
  return (
    <li className="flex items-center gap-3 border-b border-line py-3 first:pt-0 last:border-0 last:pb-0">
      <span className="grid size-9 shrink-0 place-items-center rounded-xl border border-line bg-bg-subtle">
        <AppMark via={c.name} className="size-[18px]" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2 text-[13px]">
          <span className="font-medium">{c.name}</span>
          <Pill>{c.kind === 'oauth' ? 'Signed in' : `Token ····${c.tokenHint ?? ''}`}</Pill>
        </div>
        <div className="mt-0.5 text-xs leading-relaxed text-ink-3 sm:truncate">
          {c.clientName && c.clientName !== c.name ? `${c.clientName} · ` : ''}
          <Tooltip content={fmtDateTime(c.createdAt)}>
            <span>Connected {fmtWhenInline(c.createdAt)}</span>
          </Tooltip>
          {' · '}
          {c.lastUsedAt ? (
            <Tooltip content={fmtDateTime(c.lastUsedAt)}>
              <span>last used {fmtWhenInline(c.lastUsedAt)}</span>
            </Tooltip>
          ) : (
            'not used yet'
          )}
          {c.touches > 0 && ` · ${plural(c.touches, 'touch', 'touches')} logged`}
        </div>
      </div>
      <Button size="sm" variant="ghost" onClick={() => setConfirm(true)} aria-label={`Disconnect ${c.name}`}>
        <Unplug /> <span className="max-sm:hidden">Disconnect</span>
      </Button>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={`Disconnect ${c.name}?`}
        description={
          c.kind === 'oauth'
            ? `${c.name} loses access to Pulse right away. To use it again, connect it again from ${c.name}.`
            : 'This token stops working right away. Anything using it will need a new one.'
        }
        confirmLabel="Disconnect"
        onConfirm={() => del.mutateAsync(c.id).then(() => toast.success(`${c.name} disconnected`))}
      />
    </li>
  );
}

function NewTokenDialog({ open, onOpenChange, mcpUrl }: { open: boolean; onOpenChange: (v: boolean) => void; mcpUrl: string }) {
  const create = useCreateToken();
  const copy = useCopy();
  const [name, setName] = useState('Claude Code');
  const [token, setToken] = useState<string | null>(null);
  const close = (v: boolean) => {
    onOpenChange(v);
    if (!v) setTimeout(() => (setToken(null), setName('Claude Code'), create.reset()), 200);
  };
  const command = token ? `claude mcp add --transport http pulse ${mcpUrl} --header "Authorization: Bearer ${token}"` : '';

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent
        title={token ? 'Your new token' : 'Make a personal token'}
        description={
          token
            ? 'Copy it now: Pulse only stores a fingerprint, so it can’t show it again.'
            : 'For apps that take a header instead of signing in, like Claude Code or a script. Replies logged with it say “via” this name.'
        }
        className="max-w-[560px]"
        footer={
          token ? (
            <Button variant="primary" onClick={() => close(false)}>
              Done
            </Button>
          ) : (
            <>
              <Button onClick={() => close(false)}>Cancel</Button>
              <Button
                variant="primary"
                loading={create.isPending}
                disabled={!name.trim()}
                onClick={() => create.mutate(name.trim(), { onSuccess: (r) => setToken(r.token), onError: (e) => toast.error(e.message) })}
              >
                Make token
              </Button>
            </>
          )
        }
      >
        {token ? (
          <div className="space-y-4">
            <CopyField id="token" value={token} copy={copy} />
            <div>
              <p className="mb-1.5 text-[13px] font-medium">Add it to Claude Code</p>
              <CopyField id="cmd" value={command} copy={copy} />
            </div>
          </div>
        ) : (
          <Field label="Name" htmlFor="token-name">
            <Input
              id="token-name"
              autoFocus
              value={name}
              maxLength={40}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && name.trim() && create.mutate(name.trim(), { onSuccess: (r) => setToken(r.token) })}
            />
          </Field>
        )}
      </DialogContent>
    </Dialog>
  );
}

const CAN_DO: [string, string][] = [
  ['Status', 'Whether pulls are working and why not, the schedules, the Notion sync, Bright Data credit'],
  ['Read', 'The feed, any post in full, people, companies, timelines, your reply list, the Brain'],
  ['Reply', 'Log replies and other touches, save drafts, skip or reopen posts; all marked “via Claude”'],
  ['Manage', 'Assign owners, edit touches, change pull rules and schedules (admins), sync Notion'],
  ['Pull', 'Start pulls and track new people, which bill Bright Data: Claude is told to ask first'],
];

export function ConnectionsPage() {
  const { data, isLoading } = useConnections();
  const copy = useCopy();
  const [tokenOpen, setTokenOpen] = useState(false);
  const url = data?.mcpUrl ?? `${window.location.origin}/mcp`;

  return (
    <PageBody className="max-w-[880px]">
      <PageHeader
        title="Connections"
        sub="Use Pulse from Claude: ask what needs a reply, read posts, draft and log replies. Anything a connected app does is marked with its name."
      />

      <div className="space-y-5">
        <Section
          title="Add Pulse to Claude"
          sub="Pulse is an MCP server. Claude signs in with your Pulse account, so it sees and does what you can."
          actions={
            <span className="grid size-9 place-items-center rounded-xl border border-line bg-bg-subtle">
              <ClaudeMark className="size-[18px]" />
            </span>
          }
        >
          <CopyField id="url" value={url} copy={copy} className="mb-5" />
          <div className="grid gap-6 md:grid-cols-2">
            <div className="min-w-0">
              <p className="mb-2.5 text-[13px] font-medium">Claude app or claude.ai</p>
              <ol className="space-y-2.5">
                <Step n={1}>
                  Open <span className="font-medium text-ink">Settings → Connectors</span> and choose <span className="font-medium text-ink">Add custom connector</span>.
                </Step>
                <Step n={2}>Name it Pulse, paste the URL above and add it.</Step>
                <Step n={3}>Click Connect, sign in to Pulse if asked, and allow access.</Step>
              </ol>
            </div>
            <div className="min-w-0">
              <p className="mb-2.5 text-[13px] font-medium">Claude Code</p>
              <ol className="space-y-2.5">
                <Step n={1}>
                  Run this in a terminal:
                  <CopyField id="cc" value={`claude mcp add --transport http pulse ${url}`} copy={copy} className="mt-1.5" />
                </Step>
                <Step n={2}>
                  In Claude Code, run <code className="rounded bg-surface-2 px-1 py-0.5 text-[12px]">/mcp</code>, pick pulse and sign in. Or use a personal token below.
                </Step>
              </ol>
            </div>
          </div>
        </Section>

        <Section
          title="Connected apps"
          sub="Apps signed in as you, and your personal tokens."
          actions={
            <Button size="sm" onClick={() => setTokenOpen(true)}>
              <Plus /> Personal token
            </Button>
          }
        >
          {isLoading ? (
            <div className="space-y-3">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          ) : data?.connections.length ? (
            <ul>
              <AnimatePresence initial={false}>
                {data.connections.map((c) => (
                  <motion.div key={c.id} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.2 }}>
                    <ConnectionRow c={c} />
                  </motion.div>
                ))}
              </AnimatePresence>
            </ul>
          ) : (
            <Empty title="Nothing connected yet" className="py-8">
              Add Pulse to Claude above, or make a personal token for Claude Code or a script.
            </Empty>
          )}
        </Section>

        <Section title="What Claude can do in Pulse">
          <dl className="divide-y divide-line">
            {CAN_DO.map(([k, v]) => (
              <div key={k} className="grid gap-1 py-2.5 first:pt-0 last:pb-0 sm:grid-cols-[96px_1fr] sm:gap-4">
                <dt className="text-[13px] font-medium">{k}</dt>
                <dd className="text-[13px] leading-relaxed text-ink-2">{v}</dd>
              </div>
            ))}
          </dl>
          <p className="mt-4 flex items-start gap-2 text-xs leading-relaxed text-ink-3">
            <KeyRound className="mt-0.5 size-3.5 shrink-0" />
            Pulse can’t post on LinkedIn, and neither can Claude through it. Replies are posted by you; Claude drafts and records them.
          </p>
        </Section>
      </div>

      <NewTokenDialog open={tokenOpen} onOpenChange={setTokenOpen} mcpUrl={url} />
    </PageBody>
  );
}
