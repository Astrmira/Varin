import React from 'react';
import { updateDesktopSettings } from '@/lib/persistence';
import { usePreferencesStore } from '@/stores/usePreferencesStore';
import { useUIStore } from '@/stores/useUIStore';
import { setFilesViewShowGitignored, useFilesViewShowGitignored } from '@/lib/filesViewShowGitignored';
import { useI18n } from '@/lib/i18n';
import {
  SettingsSection,
  SettingsControlGroup,
  SettingsRadioGroup,
  SettingsRadioOption,
  SettingsCheckboxRow,
  SETTINGS_OPTION_STACK_CLASS,
} from '@/components/sections/shared/SettingsSection';

export const GitSettings: React.FC = () => {
  const { t } = useI18n();
  const settingsGitmojiEnabled = usePreferencesStore((state) => state.settingsGitmojiEnabled);
  const setSettingsGitmojiEnabled = usePreferencesStore((state) => state.setSettingsGitmojiEnabled);
  const showGitignored = useFilesViewShowGitignored();
  const gitChangesViewMode = useUIStore((state) => state.gitChangesViewMode);
  const setGitChangesViewMode = useUIStore((state) => state.setGitChangesViewMode);

  const viewOptions = React.useMemo(
    () => [
      { id: 'flat' as const, label: t('settings.varin.git.option.flatList') },
      { id: 'tree' as const, label: t('settings.varin.git.option.treeView') },
    ],
    [t]
  );

  const handleGitmojiChange = React.useCallback(async (enabled: boolean) => {
    setSettingsGitmojiEnabled(enabled);
    try {
      await updateDesktopSettings({
        gitmojiEnabled: enabled,
      });
    } catch (error) {
      console.warn('Failed to save gitmoji setting:', error);
    }
  }, [setSettingsGitmojiEnabled]);

  const handleGitChangesViewModeChange = React.useCallback((mode: 'flat' | 'tree') => {
    if (mode === gitChangesViewMode) {
      return;
    }

    setGitChangesViewMode(mode);
    void updateDesktopSettings({ gitChangesViewMode: mode });
  }, [gitChangesViewMode, setGitChangesViewMode]);

  return (
    <SettingsSection title={t('settings.varin.git.title')}>
      <div className={SETTINGS_OPTION_STACK_CLASS}>
        <SettingsControlGroup
          settingsItem="git.changes-view"
          title={t('settings.varin.git.changesViewTitle')}
        >
          <SettingsRadioGroup aria-label={t('settings.varin.git.changesViewAria')}>
            {viewOptions.map((option) => (
              <SettingsRadioOption
                key={option.id}
                selected={gitChangesViewMode === option.id}
                onSelect={() => {
                  handleGitChangesViewModeChange(option.id);
                }}
                label={option.label}
                ariaLabel={t('settings.varin.git.optionAria', { option: option.label })}
              />
            ))}
          </SettingsRadioGroup>
        </SettingsControlGroup>

        <SettingsCheckboxRow
          settingsItem="git.gitmoji"
          checked={settingsGitmojiEnabled}
          onChange={(checked) => {
            void handleGitmojiChange(checked);
          }}
          label={t('settings.varin.git.enableGitmoji')}
          ariaLabel={t('settings.varin.git.enableGitmojiAria')}
        />

        <SettingsCheckboxRow
          settingsItem="git.gitignored-files"
          checked={showGitignored}
          onChange={setFilesViewShowGitignored}
          label={t('settings.varin.git.showGitignored')}
          ariaLabel={t('settings.varin.git.showGitignoredAria')}
        />
      </div>
    </SettingsSection>
  );
};
