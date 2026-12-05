import React from 'react';
import { useI18n, type Locale } from '@/lib/i18n';
import { useUIStore } from '@/stores/useUIStore';
import { reportSettingsSaveState, updateDesktopSettings } from '@/lib/persistence';
import { readStoredLocale } from '@/lib/i18n/runtime';
import { isDesktopShell, isWebRuntime } from '@/lib/desktop';
import { useDeviceInfo } from '@/lib/device';
import { usePwaDetection } from '@/hooks/usePwaDetection';
import { DEFAULT_PWA_INSTALL_NAME, usePwaInstallPreferences } from '@/hooks/usePwaInstallPreferences';
import { supportsMobileKeyboardResizeContent, type MobileKeyboardMode } from '@/lib/mobileKeyboardMode';
import { getStoredMobileLayoutPreference, setStoredMobileLayoutPreference, type MobileLayoutPreference } from '@/lib/mobileLayoutPreference';
import { After, Btn, Chip, CommitField, Page, Row, Section, Seg, Select, Sw, UnitBar, useSettingsShell } from '@/components/sections/shared/kit';
import { MobileSettingChoice } from '@/components/sections/shared/MobileSettingChoice';
import { SettingsScopeLabel } from '@/components/sections/shared/SettingsScope';
import { useDesktopNetwork } from '@/components/sections/varin/useDesktopNetwork';

/** 通用: language and time formats, how the app starts and how it is installed. */
export function GeneralPage() {
  const { t, locale, locales, setLocale, label } = useI18n();
  const { mobileLayout: mobileSettings } = useSettingsShell();
  const { isMobile } = useDeviceInfo();
  const { browserTab } = usePwaDetection();
  const timeFormat = useUIStore(state => state.timeFormatPreference);
  const setTimeFormat = useUIStore(state => state.setTimeFormatPreference);
  const weekStart = useUIStore(state => state.weekStartPreference);
  const setWeekStart = useUIStore(state => state.setWeekStartPreference);
  const keyboardMode = useUIStore(state => state.mobileKeyboardMode);
  const setKeyboardMode = useUIStore(state => state.setMobileKeyboardMode);
  const desktop = useDesktopNetwork('general');

  const web = isWebRuntime() && !isDesktopShell();
  const showInstallName = web && browserTab;
  const showOrientation = web;
  const showKeyboard = web && supportsMobileKeyboardResizeContent();
  const showMobileLayout = isMobile && web;
  const [mobileLayout, setMobileLayout] = React.useState<MobileLayoutPreference>(() => getStoredMobileLayoutPreference());
  const { installName, orientation, applyInstallName, applyOrientation } = usePwaInstallPreferences(showInstallName || showOrientation);

  const desktopTag = <Chip tiny>{t('settings.kit.desktopOnly')}</Chip>;
  const startup = desktop.isLocalDesktop && (desktop.launchAtLoginSupported || desktop.minimizeToTraySupported || desktop.isMacDesktop);
  const languageKey = 'settings.appearance.language.label';
  const clockKey = 'settings.varin.visual.field.timeFormat';
  const weekKey = 'settings.general.weekStart';
  const languages = locales.map(value => ({ value, label: label(value), text: label(value) }));
  const clocks = [{ value: 'auto', label: t('settings.kit.auto') }, { value: '24h', label: t('settings.general.clock24') }, { value: '12h', label: t('settings.general.clock12') }] as const;
  const weeks = [{ value: 'auto', label: t('settings.kit.auto') }, { value: 'monday', label: t('settings.varin.visual.option.weekStart.monday.label') }, { value: 'sunday', label: t('settings.varin.visual.option.weekStart.sunday.label') }] as const;
  const changeLanguage = (value: Locale) => { setLocale(value); reportSettingsSaveState(readStoredLocale() === value ? 'saved' : 'error'); };
  const changeClock = (value: typeof timeFormat) => { setTimeFormat(value); void updateDesktopSettings({ timeFormatPreference: value }); };
  const changeWeek = (value: typeof weekStart) => { setWeekStart(value); void updateDesktopSettings({ weekStartPreference: value }); };
  return <Page title={t('settings.page.general.title')} description={t('settings.general.description')} scope={<SettingsScopeLabel kind="mixed" />}>
    <Section title={t('settings.general.region')} after={<After>{t('settings.general.regionScope')}</After>}>
      {mobileSettings ? <>
        <MobileSettingChoice id="appearance.language" titleKey={languageKey} value={locale} options={languages} onChange={changeLanguage} />
        <MobileSettingChoice id="appearance.time-format" titleKey={clockKey} value={timeFormat} options={clocks} onChange={changeClock} />
        <MobileSettingChoice id="appearance.week-start" titleKey={weekKey} value={weekStart} options={weeks} onChange={changeWeek} />
      </> : <>
        <Row label={t(languageKey)} item="appearance.language">
          <Select value={locale} label={t('settings.appearance.language.select')} options={languages} onChange={value => changeLanguage(value as Locale)} />
        </Row>
        <Row label={t(clockKey)} item="appearance.time-format">
          <Seg value={timeFormat} label={t(clockKey)} onChange={changeClock} options={clocks} />
        </Row>
        <Row label={t(weekKey)} item="appearance.week-start">
          <Seg value={weekStart} label={t(weekKey)} onChange={changeWeek} options={weeks} />
        </Row>
      </>}
    </Section>

    {startup ? <Section title={t('settings.general.startup')}>
      {desktop.launchAtLoginSupported ? <Row label={t('settings.general.launchAtLogin')} tag={desktopTag} item="sessions.desktop-launch-at-login">
        <Sw checked={desktop.launchAtLoginEnabled} disabled={desktop.isSavingLaunchAtLogin} label={t('settings.general.launchAtLogin')} onChange={() => void desktop.handleLaunchAtLoginToggle()} />
      </Row> : null}
      {desktop.minimizeToTraySupported ? <Row label={t('settings.general.tray')} tag={desktopTag} description={t('settings.general.trayHint')} item="sessions.desktop-minimize-to-tray">
        <Sw checked={desktop.minimizeToTrayEnabled} disabled={desktop.isSavingMinimizeToTray} label={t('settings.general.tray')} onChange={() => void desktop.handleMinimizeToTrayToggle()} />
      </Row> : null}
      {desktop.isMacDesktop ? <Row label={t('settings.general.menuBar')} tag={<Chip tiny>macOS</Chip>} description={t('settings.general.menuBarHint')} item="sessions.desktop-mac-menu-bar">
        <Sw checked={desktop.draftMacMenuBarEnabled} disabled={desktop.isLoading || desktop.isSaving} label={t('settings.general.menuBar')} onChange={desktop.setDraftMacMenuBarEnabled} />
      </Row> : null}
      {desktop.isMacDesktop ? <UnitBar dirty={desktop.isDirty} saving={desktop.isSaving} error={desktop.error ?? undefined} saveDisabled={desktop.saveDisabled}
        message={t('settings.general.restartNeeded')} saveLabel={t('settings.varin.desktopNetwork.actions.saveAndRestart')}
        onSave={desktop.handleSaveAndRestart} onCancel={desktop.discard} /> : null}
      {desktop.error && !desktop.isMacDesktop ? <Row description={<span className="sk-faint">{desktop.error}</span>} /> : null}
    </Section> : null}

    {showInstallName || showOrientation ? <Section title={t('settings.general.install')} description={t('settings.general.installHint')}>
      {showInstallName ? <Row label={t('settings.general.appName')} description={t('settings.general.appNameHint')} item="appearance.pwa-install-name">
        <CommitField value={installName} maxLength={64} aria-label={t('settings.varin.visual.field.pwaInstallAppNameAria')} onCommit={(value) => void applyInstallName(value)} />
        <Btn kind="ghost" sm icon="restart" tip={t('settings.common.actions.reset')} disabled={installName === DEFAULT_PWA_INSTALL_NAME} onClick={() => void applyInstallName('')} />
      </Row> : null}
      {showOrientation ? <Row label={t('settings.general.orientation')} item="appearance.pwa-orientation">
        <Select value={orientation} label={t('settings.general.orientation')} onChange={(value) => void applyOrientation(value)}
          options={[{ value: 'system', label: t('settings.general.followSystem') }, { value: 'portrait', label: t('settings.general.portrait') }, { value: 'landscape', label: t('settings.general.landscape') }]} />
      </Row> : null}
    </Section> : null}

    {showKeyboard || showMobileLayout ? <Section title={t('settings.general.mobile')}>
      {showKeyboard ? <Row label={t('settings.general.keyboard')} item="appearance.mobile-keyboard-mode">
        <Select value={keyboardMode} label={t('settings.general.keyboard')} onChange={(value: MobileKeyboardMode) => { setKeyboardMode(value); void updateDesktopSettings({ mobileKeyboardMode: value }); }}
          options={[
            { value: 'native', label: t('settings.general.keyboardNative') },
            { value: 'resize-content', label: t('settings.general.keyboardResize'), description: t('settings.general.keyboardResizeHint') },
          ]} />
      </Row> : null}
      {showMobileLayout ? <Row label={t('settings.varin.visual.section.mobileLayout')} description={t('settings.general.mobileLayoutHint')}>
        <Seg value={mobileLayout} label={t('settings.varin.visual.section.mobileLayout')}
          onChange={(value) => { setMobileLayout(value); setStoredMobileLayoutPreference(value); window.location.reload(); }}
          options={[{ value: 'default', label: t('settings.varin.visual.option.mobileLayout.default') }, { value: 'new', label: t('settings.varin.visual.option.mobileLayout.new') }]} />
      </Row> : null}
    </Section> : null}
  </Page>;
}
