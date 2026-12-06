import React from 'react';
import type { ModelCatalogField } from '@varin/application-client';
import { useI18n } from '@/lib/i18n';
import { ModelFieldContext } from './model-field-context';

export function ModelFieldStatus({ field }: { field: ModelCatalogField }) {
  const { t } = useI18n();
  const context = React.useContext(ModelFieldContext);
  if (!context?.defaults || !context.model.catalog?.overrides.includes(field)) return null;
  return <button type="button" className="typography-micro font-normal text-muted-foreground underline underline-offset-2 hover:text-foreground"
    onClick={() => context.onFollow(field)}>{t('settings.models.fieldRestore')}</button>;
}
export function ModelFieldLabel({ field, children }: { field: ModelCatalogField; children: React.ReactNode }) {
  return <span className="flex flex-wrap items-baseline gap-x-2 gap-y-1">{children}<ModelFieldStatus field={field} /></span>;
}
