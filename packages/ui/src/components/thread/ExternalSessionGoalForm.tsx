import React from 'react';
import type { ExternalAgentsAPI, ExternalSessionGoal, ExternalSessionGoalCommand } from '@varin/application-client';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { useI18n } from '@/lib/i18n';

export function ExternalSessionGoalForm({ api, id, done }: { api: ExternalAgentsAPI; id: string; done(): void }) {
  const { t } = useI18n();
  const [goal, setGoal] = React.useState<ExternalSessionGoal | null>();
  const [objective, setObjective] = React.useState('');
  const [budget, setBudget] = React.useState('');
  const [error, setError] = React.useState<string>();
  const [saving, setSaving] = React.useState(false);
  const keys = React.useRef(new Map<string, string>());
  React.useEffect(() => {
    const controller = new AbortController();
    void api.sessionGoal(id, { action: 'get' }, controller.signal).then(value => {
      if (controller.signal.aborted) return;
      setGoal(value);
      setObjective(value?.objective ?? '');
      setBudget(value?.tokenBudget?.toString() ?? '');
    }, reason => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason)); });
    return () => controller.abort();
  }, [api, id]);
  const tokenBudget = budget.trim() === '' ? null : Number(budget);
  const valid = tokenBudget === null || Number.isSafeInteger(tokenBudget) && tokenBudget > 0;
  const apply = async (action: 'set' | 'clear') => {
    if (saving) return;
    const values = action === 'set' ? { action, objective: objective.trim(), tokenBudget } : { action };
    const identity = JSON.stringify(values);
    const key = keys.current.get(identity) ?? crypto.randomUUID();
    keys.current.set(identity, key);
    setSaving(true); setError(undefined);
    try {
      await api.sessionGoal(id, { ...values, key } as ExternalSessionGoalCommand);
      keys.current.delete(identity);
      done();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally { setSaving(false); }
  };
  return <div className="space-y-3 typography-ui-label">
    {goal === undefined && !error && <p role="status">{t('common.loading')}</p>}
    {goal !== undefined && <>
      <label className="block space-y-1">
        <span>{t('external.goal.objective')}</span>
        <Textarea value={objective} onChange={event => setObjective(event.target.value)} disabled={saving} />
      </label>
      <label className="block space-y-1">
        <span>{t('external.goal.budget')}</span>
        <Input type="number" min="1" step="1" value={budget} onChange={event => setBudget(event.target.value)} disabled={saving} />
      </label>
      {goal && <p className="typography-meta text-muted-foreground">
        {goal.status}{goal.tokensUsed === undefined ? '' : ` · ${goal.tokensUsed.toLocaleString()}${goal.tokenBudget ? ` / ${goal.tokenBudget.toLocaleString()}` : ''} tokens`}
      </p>}
      <div className="flex justify-end gap-2">
        {goal && <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => void apply('clear')}>{t('external.goal.clear')}</Button>}
        <Button type="button" size="sm" disabled={saving || !objective.trim() || !valid} onClick={() => void apply('set')}>{t('external.save')}</Button>
      </div>
    </>}
    {error && <p role="alert" className="break-words text-destructive">{error}</p>}
  </div>;
}
