import React from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Icon } from '@/components/icon/Icon';
import type { IconName } from '@/components/icon/icons';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/lib/i18n';
import { documentMotionLevel } from '@/lib/motion/preference';
import { SwapText } from '@/components/motion/SwapText';
import { cn } from '@/lib/utils';
import type { ToolDisplayStatus } from './toolInvocation';
import { ExpandedToolContext, useToolDisclosureChoices } from './toolDisclosureContext';

export const WorkActions = React.createContext<React.ReactNode>(null);
export const WorkRail = React.createContext(false);
export const WorkPanelContent = React.createContext(false);
export const ToolStepPresentation = React.createContext<{
  callId: string; failure?: string; raw: React.ReactNode; status: ToolDisplayStatus; media?: React.ReactNode;
} | null>(null);

export function WorkAction({ label, icon, ...props }: React.ComponentProps<typeof Button> & { label: string; icon: IconName }) {
  return <Tooltip><TooltipTrigger asChild><Button type="button" variant="ghost" size="icon" aria-label={label} title={label} className="work-action" {...props}>
    <Icon name={icon} className="size-3.5" />
  </Button></TooltipTrigger><TooltipContent>{label}</TooltipContent></Tooltip>;
}

export function WorkButton(props: React.ComponentProps<typeof Button>) {
  return <Button type="button" variant="outline" size="xs" {...props} />;
}

export function FileLineCounts({ counts }: { counts: { added: number; removed: number } }) {
  return <span className="work-file-counts"><span>+{counts.added}</span><span>−{counts.removed}</span></span>;
}

export const WorkOutputTail = React.memo(function WorkOutputTail({ text }: { text: string }) {
  const end = text.endsWith('\n') ? text.length - 1 : text.length;
  let start = end;
  for (let line = 0; line < 4 && start >= 0; line++) start = text.lastIndexOf('\n', start - 1);
  return <pre className="work-tail" aria-live="off">{text.slice(start + 1, end)}</pre>;
});

export function WorkPanel({ children, raw, className }: { children?: React.ReactNode; raw?: React.ReactNode; className?: string }) {
  const { t } = useI18n();
  const [showRaw, setShowRaw] = React.useState(false);
  return <div className={cn('work-panel', className)}>
    {raw != null && <div className="work-panel-toolbar"><WorkAction icon="code-sslash" label={t('chat.tools.details')}
      aria-pressed={showRaw} onClick={() => setShowRaw(value => !value)} /></div>}
    <WorkPanelContent.Provider value>{children}</WorkPanelContent.Provider>
    {showRaw && raw}
  </div>;
}

type WorkRowProps = {
  icon: IconName;
  title: React.ReactNode;
  meta?: React.ReactNode;
  status?: ToolDisplayStatus;
  expanded?: boolean;
  controls?: string;
  onClick?(): void;
  jump?: boolean;
  actions?: boolean;
  className?: string;
};

export function WorkRow({ icon, title, meta, status, expanded, controls, onClick, jump, className, actions = true }: WorkRowProps) {
  const hoverActions = React.useContext(WorkActions);
  const rail = React.useContext(WorkRail);
  const { t } = useI18n();
  const hasMeta = meta != null && meta !== '' && meta !== false;
  const statusText = status && status !== 'success' ? t(`chat.timeline.tools.${status}`) : undefined;
  const content = <>
    <span className="work-row-node" aria-hidden="true"><Icon name={icon} className="size-3.5" /></span>
    <span className="work-row-title">{title}</span>
    {(hasMeta || statusText) && <span className="work-row-meta">
      {meta}{hasMeta && statusText ? ' · ' : null}{statusText}
    </span>}
  </>;
  return <div className={cn('work-row', className)} data-rail={rail || undefined} data-status={status}>
    {onClick ? <button type="button" className="work-row-hit" aria-expanded={jump ? undefined : expanded} aria-controls={controls}
      title={jump ? t('chat.workProcess.jump') : undefined} onClick={onClick}>{content}
      <Icon name={jump ? 'arrow-right-up' : 'arrow-right-s'} className={cn('work-row-chevron size-3.5', jump && 'work-row-jump')} /></button>
      : <div className="work-row-hit">{content}</div>}
    {actions && hoverActions && <div className="work-hover-actions">{hoverActions}</div>}
  </div>;
}

export function WorkStep({ id, children, raw, below, initiallyExpanded = false, onExpanded, className, panelClassName, ...row }:
  Omit<WorkRowProps, 'expanded' | 'onClick' | 'controls'> & {
    id: string; children?: React.ReactNode; raw?: React.ReactNode; below?: React.ReactNode;
    initiallyExpanded?: boolean; onExpanded?(open: boolean): void; panelClassName?: string;
  }) {
  const choices = useToolDisclosureChoices();
  const nestedDetail = React.useContext(ExpandedToolContext);
  const defaultOpen = initiallyExpanded || nestedDetail && id.startsWith('tool:');
  const [expanded, setExpanded] = React.useState(() => choices?.get(id) ?? defaultOpen);
  const panel = React.useId();
  React.useEffect(() => { if (!choices?.has(id)) setExpanded(defaultOpen); }, [choices, id, defaultOpen]);
  React.useEffect(() => { onExpanded?.(expanded); }, [expanded, onExpanded]);
  const hasPanel = children != null || raw != null;
  return <div className={cn('work-step', className)} data-conversation-tool-disclosure={id} data-expanded={expanded || undefined}>
    <WorkRow {...row} expanded={hasPanel ? expanded : undefined} controls={hasPanel ? panel : undefined}
      onClick={hasPanel ? () => { choices?.set(id, !expanded); setExpanded(!expanded); } : undefined} />
    <WorkRail.Provider value={false}><WorkActions.Provider value={null}>
      {below}
      <AnimatePresence initial={false}>
        {hasPanel && expanded && <motion.div id={panel} className="work-step-fold" initial={{ height: 0, opacity: 0 }}
          animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }}
          transition={{ duration: documentMotionLevel() === 'full' ? .2 : 0, ease: [.2, .7, .2, 1] }}>
          <WorkPanel raw={raw} className={panelClassName}>{children}</WorkPanel>
        </motion.div>}
      </AnimatePresence>
    </WorkActions.Provider></WorkRail.Provider>
  </div>;
}

export function ToolStep({ id, below, status, raw, ...props }: React.ComponentProps<typeof WorkStep>) {
  const presentation = React.useContext(ToolStepPresentation);
  const tool = presentation && id === `tool:${presentation.callId}` ? presentation : undefined;
  return <WorkStep {...props} id={id} status={status ?? tool?.status} raw={raw ?? tool?.raw}
    below={<>{tool?.failure && <p role="alert" className="work-step-error">{tool.failure}</p>}{tool?.media}{below}</>} />;
}

export function workCardId(callId: string) { return `conversation-card:${callId}`; }

export function revealWorkCard(id: string): boolean {
  const card = document.getElementById(id);
  if (!card) return false;
  const animated = documentMotionLevel() === 'full';
  card.scrollIntoView?.({ block: 'nearest', behavior: animated ? 'smooth' : 'instant' });
  card.focus({ preventScroll: true });
  if (animated) card.animate?.([{ boxShadow: '0 0 0 2px var(--ring)' }, { boxShadow: '0 0 0 0 transparent' }], 1000);
  return true;
}

export function WorkCard({ id, icon, title, status, tone, actions, children, className, label }: {
  id?: string; icon: IconName; title: React.ReactNode; status?: React.ReactNode; tone?: 'warning' | 'error';
  actions?: React.ReactNode; children?: React.ReactNode; className?: string; label?: string;
}) {
  const hoverActions = React.useContext(WorkActions);
  return <section id={id} tabIndex={id ? -1 : undefined} className={cn('work-card', className)} data-tone={tone} aria-label={label}>
    <header className="work-card-heading">
      <span className="work-card-icon"><Icon name={icon} className="size-3.5" /></span>
      <span className="work-card-title">{title}</span>
      {status != null && <span className="work-card-status">{status}</span>}
      {hoverActions && <div className="work-hover-actions">{hoverActions}</div>}
    </header>
    <WorkActions.Provider value={null}>{children}</WorkActions.Provider>
    {actions != null && <footer className="work-card-actions">{actions}</footer>}
  </section>;
}

export function workDuration(ms: number, t: ReturnType<typeof useI18n>['t']) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return t('common.duration.secondsCompact', { seconds });
  return seconds < 3600 ? t('common.duration.minutesSecondsCompact', { minutes: Math.floor(seconds / 60), seconds: seconds % 60 })
    : t('common.duration.hoursMinutesCompact', { hours: Math.floor(seconds / 3600), minutes: Math.floor(seconds / 60) % 60 });
}

export function WorkProcessHeading({ expanded, active, count, durationMs, startedAt, current, currentRunning = active, failures = 0, onToggle }:
  { expanded: boolean; active: boolean; count: number; durationMs?: number; startedAt?: number; current?: string; currentRunning?: boolean; failures?: number; onToggle(): void }) {
  const { t } = useI18n();
  const collapsedLive = active && !expanded && current != null;
  const elapsed = React.useRef<number | undefined>(undefined);
  const duration = elapsed.current === undefined ? durationMs : Math.max(elapsed.current, durationMs ?? 0);
  return <button type="button" className="work-process-heading" data-scroll-preserve-follow data-completed-work={!active || undefined} aria-expanded={expanded} onClick={onToggle}>
    <Icon name="arrow-right-s" className="size-3.5 work-process-chevron" />
    {collapsedLive ? <SwapText className="work-process-current" text={current} live={currentRunning} />
      : <span>{t(active ? 'chat.workProcess.running' : 'chat.workProcess.completed',
        { time: duration === undefined ? '' : workDuration(duration, t) }).trim()}</span>}
    <span className="work-process-meta">· {t(count === 1 ? 'chat.workProcess.singleStep' : 'chat.workProcess.steps', { count })}</span>
    {active && startedAt !== undefined && <WorkElapsed startedAt={startedAt} elapsed={elapsed} />}
    {failures > 0 && <span className="work-process-failures">{t('chat.dialogue.failures', { count: failures })}</span>}
  </button>;
}

function WorkElapsed({ startedAt, elapsed }: { startedAt: number; elapsed: React.RefObject<number | undefined> }) {
  const { t } = useI18n();
  const [now, setNow] = React.useState(Date.now);
  React.useEffect(() => { const interval = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(interval); }, []);
  const duration = Math.max(elapsed.current ?? 0, now - startedAt);
  React.useLayoutEffect(() => { elapsed.current = duration; }, [elapsed, duration]);
  return <span className="work-process-meta work-process-clock">{workDuration(duration, t)}</span>;
}
