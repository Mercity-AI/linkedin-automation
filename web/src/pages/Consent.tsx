import { motion } from 'motion/react';
import { Check } from 'lucide-react';
import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Logo } from '@/components/Layout';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { AppMark } from '@/components/via';
import { api } from '@/lib/api';
import { useConsentRequest } from '@/lib/queries';

const GRANTS = [
  'See posts, people, companies, timelines and pull status',
  'Log replies and touches, save drafts, skip posts. Pulse marks them as coming from this app',
  'Change what you can change in Pulse (owners, and settings if you’re an admin)',
  'Start pulls when you ask, which bill Bright Data',
];

/** Where /authorize sends a teammate: approve or decline an app (Claude) connecting to Pulse as them. */
export function ConsentPage() {
  const [params] = useSearchParams();
  const id = params.get('request');
  const { data, error, isLoading } = useConsentRequest(id);
  const [busy, setBusy] = useState<'approve' | 'deny' | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  async function decide(decision: 'approve' | 'deny') {
    setBusy(decision);
    try {
      const { redirectTo } = await api.post<{ redirectTo: string }>(`/oauth/requests/${id}/${decision}`);
      window.location.href = redirectTo;
    } catch (e) {
      setFailed((e as Error).message);
      setBusy(null);
    }
  }

  const problem = failed ?? (error as Error | null)?.message ?? (!id ? 'This link is missing its request. Start connecting again from the app you were using.' : null);

  return (
    <div className="grid min-h-dvh place-items-center bg-bg-subtle px-4 py-10">
      <motion.div
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.35, ease: [0.22, 1, 0.36, 1] }}
        className="w-full max-w-[420px] rounded-2xl border border-line bg-surface p-7 shadow-[0_1px_2px_rgb(0_0_0/0.04)]"
      >
        <div className="mb-6 flex items-center gap-3">
          <span className="grid size-11 place-items-center rounded-xl border border-line bg-bg-subtle">
            {data ? <AppMark via={data.app.name} className="size-[22px]" /> : <Spinner className="size-4" />}
          </span>
          <span className="h-px w-6 bg-line-strong" />
          <span className="grid size-11 place-items-center rounded-xl border border-line bg-bg-subtle">
            <Logo className="size-[22px]" />
          </span>
        </div>

        {isLoading ? (
          <div className="flex items-center gap-2 text-sm text-ink-3">
            <Spinner className="size-4" /> Loading…
          </div>
        ) : problem ? (
          <>
            <h1 className="text-xl font-semibold tracking-[-0.02em]">Couldn’t connect</h1>
            <p className="mt-2 text-sm text-ink-2">{problem}</p>
          </>
        ) : (
          data && (
            <>
              <h1 className="text-xl font-semibold tracking-[-0.02em]">
                Allow {data.app.name} to use Pulse?
              </h1>
              <p className="mt-1.5 text-[13px] text-ink-3">
                It will act as <span className="font-medium text-ink-2">{data.user.name}</span> ({data.user.email}).
                {data.app.clientName && data.app.clientName !== data.app.name && <> It registered as “{data.app.clientName}”.</>}
              </p>
              <ul className="mt-5 space-y-2.5">
                {GRANTS.map((g) => (
                  <li key={g} className="flex gap-2.5 text-[13px] leading-relaxed text-ink-2">
                    <Check className="mt-0.5 size-3.5 shrink-0 text-positive" strokeWidth={2.5} />
                    {g}
                  </li>
                ))}
              </ul>
              <p className="mt-5 text-xs text-ink-3">
                You’ll go back to <span className="font-medium text-ink-2">{data.app.redirectHost}</span>. Disconnect any time from Connections in Pulse.
              </p>
              <div className="mt-6 flex gap-2">
                <Button className="flex-1" loading={busy === 'deny'} disabled={!!busy} onClick={() => decide('deny')}>
                  Cancel
                </Button>
                <Button variant="primary" className="flex-1" loading={busy === 'approve'} disabled={!!busy} onClick={() => decide('approve')}>
                  Allow
                </Button>
              </div>
            </>
          )
        )}
      </motion.div>
    </div>
  );
}
