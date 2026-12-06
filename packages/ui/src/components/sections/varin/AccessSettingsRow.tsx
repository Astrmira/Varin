import React from 'react';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Btn, Ic, LeadIcon, ObjectRow } from '@/components/sections/shared/kit';
import type { IconName } from '@/components/icon/icons';
import { useI18n } from '@/lib/i18n';

export type AccessSettingsExpansion = { open: boolean; onOpenChange(open: boolean): void };

export function AccessSettingsRow({ expansion, icon, title, description, actions, children }: {
  expansion: AccessSettingsExpansion;
  icon: IconName;
  title: string;
  description: React.ReactNode;
  actions?: React.ReactNode;
  children: React.ReactNode;
}) {
  const { t } = useI18n();
  return <Collapsible {...expansion} className="sk-free remote-access-config">
    <ObjectRow lead={<LeadIcon name={icon} />} title={title} description={description} end={<>
      <CollapsibleTrigger asChild className="w-auto">
        <Btn sm kind="ghost" aria-label={t(expansion.open ? 'settings.remoteAccess.collapseFor' : 'settings.remoteAccess.configureFor', { name: title })}>
          {t(expansion.open ? 'settings.remoteAccess.collapse' : 'settings.remoteAccess.configure')}
          <Ic name={expansion.open ? 'arrow-up-s' : 'arrow-down-s'} size="sm" />
        </Btn>
      </CollapsibleTrigger>
      {actions}
    </>} />
    <CollapsibleContent className="remote-access-config-detail motion-reduce:animate-none"><div>{children}</div></CollapsibleContent>
  </Collapsible>;
}
