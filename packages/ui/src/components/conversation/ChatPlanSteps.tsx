import type { TodoItem } from '@varin/protocol';
import { Icon } from '@/components/icon/Icon';
import { useI18n } from '@/lib/i18n';
import { toolValueLabel } from './toolLabels';

export function ChatPlanSteps({ items }: { items: readonly (TodoItem & { id?: string })[] }) {
  const { t } = useI18n();
  if (!items.length) return null;
  return <ol className="tool-plan-steps">
    {items.map((item, index) => <li key={item.id ?? index}>
      <Icon name={item.status === 'completed' ? 'check' : item.status === 'in_progress'
        ? 'loader-4' : item.status === 'blocked' ? 'error-warning' : 'checkbox-blank-circle-fill'} className="size-3.5 shrink-0" />
      <span>{item.text}</span>
      <span className="typography-micro text-muted-foreground">{toolValueLabel(item.status, t)}</span>
    </li>)}
  </ol>;
}
