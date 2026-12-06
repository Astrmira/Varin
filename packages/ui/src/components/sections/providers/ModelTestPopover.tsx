import React from 'react';
import { Popover } from '@base-ui/react/popover';
import { modelThinkingLevels, type ChannelModel, type ModelConnectionTestResult, type ThreadThinkingLevel } from '@varin/application-client';
import { Button } from '@/components/ui/button';
import { dropdownMenuPopupClass } from '@/components/ui/dropdown-menu.styles';
import { Icon } from '@/components/icon/Icon';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';

export type TestModel = (model: ChannelModel, level: ThreadThinkingLevel, signal: AbortSignal) => Promise<ModelConnectionTestResult>;
type TestState = { kind: 'running' } | { kind: 'success'; result: ModelConnectionTestResult } | { kind: 'error'; message: string };

export function ModelTestPopover({ model, connectionKey, disabled, onTest }: {
  model: ChannelModel;
  connectionKey: string;
  disabled: boolean;
  onTest: TestModel;
}) {
  const { t } = useI18n();
  const [choice, setChoice] = React.useState<ThreadThinkingLevel>('off');
  const [state, setState] = React.useState<TestState | null>(null);
  const current = React.useRef<AbortController | null>(null);
  const configuration = JSON.stringify([connectionKey, model]);
  React.useLayoutEffect(() => {
    setState(null);
    return () => {
      current.current?.abort();
      current.current = null;
    };
  }, [configuration]);

  const levels = modelThinkingLevels(model);
  const level = levels.includes(choice) ? choice : levels[0] ?? 'off';
  const running = state?.kind === 'running';
  const run = async () => {
    if (disabled || current.current) return;
    const controller = new AbortController();
    current.current = controller;
    setState({ kind: 'running' });
    try {
      const result = await onTest(model, level, controller.signal);
      if (!controller.signal.aborted) setState({ kind: 'success', result });
    } catch (cause) {
      if (!controller.signal.aborted) setState({ kind: 'error', message: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      if (current.current === controller) current.current = null;
    }
  };

  return <Popover.Root>
    <Popover.Trigger render={<Button type="button" variant="outline" size="sm" />}>
      <Icon name="play" className="size-3.5" />
      {t('settings.models.test')}
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Positioner side="bottom" align="end" sideOffset={8} collisionPadding={12} className="z-50">
        <Popover.Popup className={cn(dropdownMenuPopupClass, 'w-[min(22rem,var(--available-width))] min-w-0 overflow-y-auto overscroll-contain rounded-xl bg-[var(--surface-elevated)] p-3.5 text-[var(--surface-elevated-foreground)] outline-none')}>
          <div className="mb-2 flex items-center justify-between gap-3">
            <Popover.Title className="typography-ui-label font-semibold">{t('settings.models.test')}</Popover.Title>
            <Popover.Close render={<Button type="button" variant="ghost" size="icon" className="size-7" aria-label={t('settings.models.close')} />}>
              <Icon name="close" className="size-4" />
            </Popover.Close>
          </div>
          {model.reasoning && levels.length > 1 ? <div role="group" aria-label={t('settings.models.testThinking')} className="mb-3 space-y-2">
            <p className="typography-meta text-muted-foreground">{t('settings.models.testThinking')}</p>
            <div className="flex flex-wrap gap-1">
              {levels.map(value => <Button key={value} type="button" variant="ghost" size="sm" disabled={running}
                aria-pressed={level === value} className={cn('px-1.5', level === value ? 'bg-foreground/10' : 'text-muted-foreground')}
                onClick={() => { if (value !== level) { setChoice(value); setState(null); } }}>
                {t(`settings.agents.thinking.${value}`)}
              </Button>)}
            </div>
          </div> : null}
          <Popover.Description className="mb-3 typography-micro text-muted-foreground">{t('settings.models.testHint')}</Popover.Description>
          <Button type="button" size="sm" disabled={disabled || running} aria-busy={running} onClick={() => { void run(); }}>
            <Icon name={running ? 'loader-4' : 'play'} className={cn('size-3.5', running && 'animate-spin')} />
            {t(running ? 'settings.models.testing' : 'settings.models.runTest')}
          </Button>
          {state?.kind === 'success' ? <div role="status" className="mt-3 space-y-1 border-t border-border/60 pt-3 typography-meta">
            <p className="flex items-center gap-2"><Icon name="checkbox-circle" className="size-4 text-[var(--status-success)]" />
              {t('settings.models.testPassed')} · {(state.result.elapsedMs / 1000).toFixed(1)} s</p>
            <p className="whitespace-pre-wrap break-words text-muted-foreground">{state.result.text}</p>
          </div> : null}
          {state?.kind === 'error' ? <p role="alert" className="mt-3 break-words border-t border-border/60 pt-3 typography-meta text-destructive">{state.message}</p> : null}
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>;
}
