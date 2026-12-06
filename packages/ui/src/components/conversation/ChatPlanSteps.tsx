import type { TodoItem } from '@varin/protocol';
import { Icon } from '@/components/icon/Icon';
import { useI18n } from '@/lib/i18n';
import { toolValueLabel } from './toolLabels';

export function ChatPlanSteps({ items }: { items: readonly (TodoItem & { id?: string })[] }) {
  const { t } = useI18n();
  if (!items.length) return null;
  return <ol className="tool-plan-steps">
    {items.map((item, index) => <li key={item.id ?? index}>
      <span className="work-plan-mark" data-state={item.status} aria-hidden="true">
        {item.status === 'completed' && <Icon name="check" className="size-3" />}
        {item.status === 'blocked' && <Icon name="error-warning" className="size-3" />}
      </span>
      <span>{item.text}</span>
      <span className="typography-micro text-muted-foreground">{toolValueLabel(item.status, t)}</span>
    </li>)}
  </ol>;
}
