import React from 'react';
import type { Operation } from '@varin/protocol';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/icon/Icon';
import { useI18n } from '@/lib/i18n';

const record = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const deliveryReview = (value: unknown) => {
  const review = record(value);
  return review && (review.mode === 'rule' || review.mode === 'once') && typeof review.action === 'string'
    && Array.isArray(review.fields) && Array.isArray(review.artifacts) ? review : null;
};

export function savedDelivery(operation: Operation) {
  if (!operation.host_job?.deferredEffect) return null;
  const completion = operation.call_completion;
  const data = completion?.kind === 'job_accepted' && record(completion.content?.data);
  return data && data.status === 'rule_saved' ? deliveryReview(data.delivery) : null;
}

function DeliveryPreview({ review }: { review: NonNullable<ReturnType<typeof deliveryReview>> }) {
  const { t } = useI18n();
  const artifacts = (review.artifacts as unknown[]).filter((label): label is string => typeof label === 'string');
  const fields = (review.fields as unknown[]).map(record).filter(field => typeof field?.label === 'string');
  return <div className="thread-permission-preview space-y-2">
    <p className="thread-permission-subject">{String(review.action)}</p>
    <p className="thread-permission-scope">{t(review.mode === 'rule' ? 'thread.delivery.future' : 'thread.delivery.once')}
      {Boolean(review.includeReply) && <> {t('thread.delivery.reply')}</>}
    </p>
    <dl className="thread-permission-delivery">
      {typeof review.connection === 'string' && <div><dt>{t('thread.delivery.account')}</dt><dd>{review.connection}</dd></div>}
      {fields.map((field, index) => <div key={index}><dt>{String(field?.label)}</dt>
        <dd>{typeof field?.value === 'string' ? field.value : JSON.stringify(field?.value, null, 2)}</dd></div>)}
      {artifacts.length > 0 && <div><dt>{t('thread.delivery.artifacts')}</dt><dd><ul>{artifacts.map((label, index) => <li key={index}>
        {label || t('thread.delivery.artifact', { number: index + 1 })}</li>)}</ul></dd></div>}
    </dl>
  </div>;
}

/** The Host persists an explicit user rule; Catalog decides this original action. */
export function ThreadPermission({ operation, enabled, onDecide, onRevise, savedControls }: {
  operation: Operation;
  enabled: boolean;
  onDecide: (permissionId: string, decision: 'allow_once' | 'allow_always' | 'deny') => Promise<Operation>;
  onRevise?(): void;
  savedControls?: React.ReactNode;
}) {
  const { t } = useI18n();
  const original = record(record(operation.result?.kind === 'control' ? operation.result.value : undefined)?.permission);
  const [receipt, setReceipt] = React.useState<{ id: string; permission: Record<string, unknown> }>();
  const [pending, setPending] = React.useState(false), [error, setError] = React.useState<string>();
  const active = React.useRef(original?.id); active.current = original?.id ?? receipt?.id;
  const busy = React.useRef(false), mounted = React.useRef(true);
  React.useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const permission = receipt && (!original || receipt.id === original.id) ? receipt.permission : original;
  const call = record(permission?.call), scope = record(permission?.scope), persistent = record(scope?.persistent);
  const saved = savedDelivery(operation);
  if (saved) return <section className="thread-permission" aria-label={t('thread.delivery.saved')}>
    <h3 className="flex items-center gap-2"><Icon name="check" className="size-3.5" />{t('thread.delivery.saved')}</h3>
    <DeliveryPreview review={saved} />
    {savedControls}
  </section>;
  if (!permission || !call || !scope || typeof permission.id !== 'string') return null;
  const delivery = deliveryReview(scope.delivery), rule = delivery?.mode === 'rule';
  if (rule && operation.phase === 'terminal' && permission.decision === 'deny') return null;
  const id = permission.id;
  const ready = enabled && operation.phase === 'waiting' && !operation.cancel_requested && permission.decision === null;
  const choose = async (decision: 'allow_once' | 'allow_always' | 'deny') => {
    if (!ready || busy.current) return;
    busy.current = true; setPending(true); setError(undefined);
    try {
      const result = await onDecide(id, decision);
      const confirmed = record(record(result.result?.kind === 'control' ? result.result.value : undefined)?.permission);
      if (mounted.current && active.current === id && confirmed?.id === id) {
        setReceipt({ id, permission: confirmed });
        if (rule && decision === 'deny') onRevise?.();
      }
    } catch (failure) {
      if (mounted.current && active.current === id) setError(failure instanceof Error ? failure.message : String(failure));
    } finally { busy.current = false; if (mounted.current && active.current === id) setPending(false); }
  };
  const tool = String(persistent?.tool ?? call.name), args = record(call.arguments);
  const onceOnly = scope.confirmation === 'always';
  const targets = Array.isArray(persistent?.targets) ? persistent.targets.map(record).filter((target): target is Record<string, unknown> => target !== null) : [];
  const subject = typeof args?.path === 'string' ? args.path : typeof args?.url === 'string' ? args.url : '';
  const title = t(rule ? 'thread.delivery.proposal' : 'chat.permission.title');
  return <section aria-label={title} className="thread-permission">
    <h3>{title}</h3>
    {delivery ? <DeliveryPreview review={delivery} /> : <>
    <p className="thread-permission-subject">{tool}{subject && <> · {subject}</>}</p>
    {persistent && <p className="thread-permission-scope">{persistent.scope === 'targets' ? t('chat.permission.targetScope') : t('chat.permission.scope', { tool })}</p>}
    {targets.length > 0 && <ul className="thread-permission-scope">{targets.map((target, index) => <li key={index}>
      {String(target.label ?? target.tool)}{target.authority ? <> · {t('settings.permissions.authority')}</> : null}
    </li>)}</ul>}
    {onceOnly && <div className="thread-permission-preview">
      <p>{String(scope.reason)}</p>
      <dl>{Object.entries(args ?? { input: call.arguments }).map(([name, value]) => <div key={name}>
        <dt className="font-medium">{name}</dt>
        <dd className="whitespace-pre-wrap break-words">{typeof value === 'string' ? value : JSON.stringify(value, null, 2)}</dd>
      </div>)}</dl>
    </div>}
    <details className="thread-permission-details"><summary>{t('chat.permission.details')}</summary>
      <p>{String(scope.reason)}</p><pre>{JSON.stringify({ arguments: call.arguments, scope, actor: permission.actor }, null, 2)}</pre>
    </details>
    </>}
    {persistent?.available === false && permission.decision === null && <p className="text-status-warning typography-meta">{t('chat.permission.unavailable')}</p>}
    {error && <p role="alert" className="typography-meta text-destructive break-words">{error.includes('permission_persisted_') ? t('chat.permission.savedUnconfirmed') : error}</p>}
    {permission.decision !== null ? <div className="thread-permission-receipt" role="status">
      <Icon name={permission.decision === 'deny' ? 'close' : 'check'} className="size-3.5" />
      <span>{t(permission.decision === 'deny' ? rule ? 'thread.delivery.revise' : 'chat.permission.denied'
        : rule ? operation.phase === 'terminal' ? 'thread.effectRule.error' : 'thread.delivery.saving'
          : permission.persisted_rule ? 'chat.permission.saved' : 'chat.permission.allowed')}</span>
      {Boolean(permission.persisted_rule) && <p>{t('chat.permission.revokeHint')}</p>}
    </div> : <div className="thread-permission-actions">
      <Button size="sm" disabled={!ready || pending} onClick={() => void choose('allow_once')}>{t(rule ? 'thread.delivery.save' : 'chat.permission.once')}</Button>
      {!onceOnly && <Button size="sm" variant="outline" disabled={!ready || pending || persistent?.available !== true} onClick={() => void choose('allow_always')}>{t('chat.permission.always')}</Button>}
      <Button size="sm" variant="ghost" disabled={!ready || pending} onClick={() => void choose('deny')}>{t(rule ? 'thread.delivery.edit' : 'chat.permission.deny')}</Button>
      {pending && <Icon name="loader-4" className="size-3.5 animate-spin motion-reduce:animate-none" />}
    </div>}
  </section>;
}
