import React from 'react';
import { Btn, Dot, LeadIcon, Note, ObjectRow, Section, Sw } from '@/components/sections/shared/kit';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useDesktopNetwork } from '@/components/sections/varin/useDesktopNetwork';
import { useI18n } from '@/lib/i18n';
import { copyTextToClipboard } from '@/lib/clipboard';
import { toast } from '@/components/ui';

export function LanAccessSettings() {
  const { t } = useI18n();
  const network = useDesktopNetwork('access');
  const [dialog, setDialog] = React.useState<'lan' | 'password'>();
  const allowed = network.savedValue;
  const lanUrl = network.activeLanUrl;
  const hasPassword = Boolean(network.savedPassword.trim());
  const close = () => { network.discard(); setDialog(undefined); };
  return <Section title={t('settings.remoteAccess.lan')}>
    <ObjectRow lead={<LeadIcon name="router" />} title={t('settings.varin.desktopNetwork.field.allowLanAccess')}
      description={allowed && lanUrl
        ? <code className="sk-mono">{lanUrl}</code>
        : t('settings.varin.desktopNetwork.field.allowLanAccessDescription')}
      end={<>
        {allowed && lanUrl && <Btn kind="ghost" sm icon="file-copy" tip={t('settings.remoteInstances.clientAuth.actions.copyAddress')}
          aria-label={t('settings.remoteInstances.clientAuth.actions.copyAddress')} onClick={async () => {
            const result = await copyTextToClipboard(lanUrl);
            if (result.ok) toast.success(t('settings.remoteInstances.clientAuth.actions.copied'));
            else toast.error(result.error);
          }} />}
        <Sw checked={allowed} disabled={network.isLoading || network.isSaving} label={t('settings.varin.desktopNetwork.field.allowLanAccessAria')} onChange={next => {
          network.setError(null); network.setDraftValue(next); setDialog('lan');
        }} />
      </>} />
    {allowed && <ObjectRow lead={<LeadIcon name="lock" />} title={t('settings.remoteAccess.password')}
      description={hasPassword ? t('settings.remoteAccess.passwordSet') : <span className="remote-access-status"><Dot state="warn" />
        {t('settings.remoteAccess.passwordMissing')}</span>}
      end={<Btn sm disabled={network.isLoading || network.isSaving} onClick={() => {
        network.setError(null); setDialog('password');
      }}>{t(hasPassword ? 'settings.remoteAccess.changePassword' : 'settings.remoteAccess.configure')}</Btn>} />}
    {!dialog && network.error && <Note kind="err" inPanel>{network.error}</Note>}
    {dialog && <Dialog open onOpenChange={open => { if (!open && !network.isSaving) close(); }}>
      <DialogContent className="sk-layer">
        <DialogHeader>
          <DialogTitle>{t(dialog === 'password' ? 'settings.remoteAccess.password'
            : network.draftValue ? 'settings.varin.desktopNetwork.field.allowLanAccess' : 'settings.remoteAccess.disableLan')}</DialogTitle>
          <DialogDescription>{t(dialog === 'password' ? 'settings.remoteAccess.passwordHelp' : 'settings.remoteAccess.restartRequired')}</DialogDescription>
        </DialogHeader>
        <form className="space-y-3" onSubmit={async event => {
          event.preventDefault();
          if (await network.handleSaveAndRestart()) setDialog(undefined);
        }}>
          {dialog === 'password' && <Input type="password" autoComplete="new-password" value={network.draftPassword}
            aria-label={t('settings.remoteAccess.password')} onChange={event => network.setDraftPassword(event.target.value)} />}
          {network.passwordlessLanAccess && <Note kind="warn">{t('settings.remoteAccess.passwordMissing')}</Note>}
          {network.error && <Note kind="err">{network.error}</Note>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={network.isSaving} onClick={close}>{t('settings.common.actions.cancel')}</Button>
            <Button type="submit" disabled={network.saveDisabled}>{t('settings.remoteAccess.saveRestart')}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>}
  </Section>;
}
