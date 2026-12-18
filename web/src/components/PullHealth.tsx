import { AnimatePresence, motion } from 'motion/react';
import { AlertTriangle, ArrowRight } from 'lucide-react';
import { Link, useLocation } from 'react-router-dom';
import { usePullHealth } from '@/lib/queries';
import { fmtDateTime, fmtWhenInline, plural } from '@/lib/utils';
import { Tooltip } from './ui/menu';

/**
 * Says so when pulls aren't working, so a quiet feed doesn't pass for a quiet LinkedIn. Shows when the latest
 * pull failed (with Bright Data's reason) or when automatic pulls are on but nothing has succeeded in a while.
 */
export function PullHealthBanner({ className }: { className?: string }) {
  const { data: h } = usePullHealth();
  const onPulls = useLocation().pathname.startsWith('/syncs');
  const show = !!h && !h.ok;

  return (
    <AnimatePresence initial={false}>
      {show && (
        <motion.div
          initial={{ opacity: 0, height: 0 }}
          animate={{ opacity: 1, height: 'auto' }}
          exit={{ opacity: 0, height: 0 }}
          transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
          className={className}
        >
          <div role="status" className="mb-5 flex gap-3 rounded-2xl border border-warning/30 bg-warning-soft/60 px-4 py-3">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
            <div className="min-w-0 flex-1 text-[13px] leading-relaxed">
              <p className="font-medium text-ink">
                {h.failing ? 'Pulls are failing, so new posts aren’t coming in' : 'No new posts are coming in'}
                {h.lastSuccessAt && (
                  <span className="font-normal text-ink-2">
                    {' · last successful pull '}
                    <Tooltip content={fmtDateTime(h.lastSuccessAt)}>
                      <span>{fmtWhenInline(h.lastSuccessAt)}</span>
                    </Tooltip>
                  </span>
                )}
              </p>
              <p className="mt-0.5 text-ink-2">
                {h.failing
                  ? `${h.error ?? 'Bright Data refused the latest pull.'}${h.failuresSinceSuccess > 1 ? ` ${plural(h.failuresSinceSuccess, 'attempt')} have failed since.` : ''}`
                  : 'Automatic pulls are on, but none has succeeded since then. The Pulls page lists each attempt.'}
              </p>
            </div>
            {!onPulls && (
              <Link to="/syncs" className="inline-flex shrink-0 items-center gap-1 self-center text-[13px] font-medium text-ink-2 transition-colors hover:text-ink">
                Pulls <ArrowRight className="size-3.5" />
              </Link>
            )}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
