import React from 'react';
import type { ChatUsage } from './types';
import { Icon } from '@/components/icon/Icon';
import { CountUp } from '@/components/motion/CountUp';
import { getCurrentIntlLocale, useI18n, type I18nKey } from '@/lib/i18n';
import {
  projectChatUsagePresentation,
  type ChatUsageMetricKey,
} from './usagePresentation';

const LABEL_KEYS: Record<ChatUsageMetricKey, I18nKey> = {
  cacheRead: 'contextSidebar.tokens.cacheRead',
  cacheWrite: 'contextSidebar.tokens.cacheWrite',
  cacheWrite1h: 'contextSidebar.tokens.cacheWrite1h',
  input: 'contextSidebar.tokens.input',
  output: 'contextSidebar.tokens.output',
  reasoning: 'contextSidebar.tokens.reasoning',
};

const ICON_NAMES: Record<ChatUsageMetricKey, React.ComponentProps<typeof Icon>['name']> = {
  cacheRead: 'database-2',
  cacheWrite: 'archive-stack',
  cacheWrite1h: 'time',
  input: 'arrow-down',
  output: 'arrow-up',
  reasoning: 'brain',
};

const formatNumber = (value: number): string => value.toLocaleString(getCurrentIntlLocale());

const UsageMetric: React.FC<{
  icon: React.ComponentProps<typeof Icon>['name'];
  label: string;
  value: number;
  animate?: boolean;
  detailed?: boolean;
}> = ({ icon, label, value, animate = false, detailed = false }) => {
  const formatted = formatNumber(value);
  if (detailed) return (
    <div className="flex items-center justify-between gap-3 tabular-nums">
      <span className="flex min-w-0 items-center gap-1.5"><Icon name={icon} className="size-3 shrink-0" />{label}</span>
      <span className="text-popover-foreground">{formatted}</span>
    </div>
  );
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap tabular-nums"
      title={`${label}: ${formatted}`}
    >
      <Icon name={icon} className="size-3 shrink-0" />
      <span aria-hidden="true"><CountUp value={value} animate={animate} format={formatNumber} /></span>
      <span className="sr-only">{label} {formatted}</span>
    </span>
  );
};

/** `animate`: the turn just finished here, so the numbers roll into place. */
export const ChatAssistantUsageFooter: React.FC<{ usage: ChatUsage; animate?: boolean; detailed?: boolean }> = ({ usage, animate = false, detailed = false }) => {
  const { t } = useI18n();
  const presentation = projectChatUsagePresentation(usage);
  if (!presentation) return null;
  return (
    <footer
      className={detailed
        ? 'space-y-1.5 border-t border-border pt-2.5 typography-meta text-muted-foreground'
        : 'flex w-max max-w-full flex-wrap items-center justify-end gap-x-2.5 gap-y-1 typography-micro text-muted-foreground'}
      aria-label={t('chat.messageUsage.label')}
      data-conversation-assistant-usage="true"
      data-conversation-turn-usage="true"
    >
      {usage.measurement === 'estimated' && <span className={detailed ? 'block' : undefined} title={t('chat.messageUsage.estimated')}>{detailed ? t('chat.messageUsage.estimated') : '≈'}</span>}
      {usage.unknownReceipts > 0 && <span className={detailed ? 'block' : undefined} title={t('chat.messageUsage.unreported')}>{detailed ? t('chat.messageUsage.unreported') : '?'}</span>}
      {presentation.metrics.map((metric) => (
        <UsageMetric
          key={metric.key}
          icon={ICON_NAMES[metric.key]}
          label={t(LABEL_KEYS[metric.key])}
          value={metric.value}
          animate={animate}
          detailed={detailed}
        />
      ))}
      {presentation.cacheHitPercent !== undefined && <span className={detailed
        ? 'flex items-center justify-between gap-3 tabular-nums'
        : 'inline-flex shrink-0 items-center gap-1 whitespace-nowrap tabular-nums'}
        title={t('chat.usage.cacheRateHint')}>
        <span>{t('chat.usage.cacheRate')}</span>
        <span className={detailed ? 'text-popover-foreground' : undefined}>{presentation.cacheHitPercent.toLocaleString(getCurrentIntlLocale(), { maximumFractionDigits: 1 })}%</span>
      </span>}
      {presentation.total !== undefined ? (
        <UsageMetric
          icon="bar-chart-box"
          label={t('contextSidebar.tokens.total')}
          value={presentation.total}
          animate={animate}
          detailed={detailed}
        />
      ) : null}
    </footer>
  );
};
