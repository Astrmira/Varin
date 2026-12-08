# Settings UI composition

Shared components provide Settings page layout, controls, search and save feedback across desktop and
mobile. Each page uses its existing settings owner for values and persistence.

## Layout and hierarchy

`SettingsPageLayout` supplies the page, scrolling and action-bar dock. `SettingsSection`,
`SettingsControlGroup`, `SettingsFieldRow`, `SettingsStackedField` and `SettingsTwoColumn` compose
fields. Shared checkbox, radio, chip, tab and disclosure components provide keyboard and touch behavior.
Mobile keeps the settings directory available while a page is open; wider layouts can show both.

## Persistence feedback

The layout displays saving, saved and error states. `SettingsActionBar` provides save/cancel controls
for drafts. Navigation uses the shared draft guard so users can decide how to handle unsaved changes.

## Search projection

[search.ts](../../../lib/settings/search.ts) and [metadata.ts](../../../lib/settings/metadata.ts) own
searchable settings and their availability. Pages expose matching `data-settings-item` targets;
navigation opens the relevant section or entity before highlighting it.

## Context boundaries and explicit policies

Context budget controls preview pointer changes and commit on release. Permission and retry rules use
drafts, while the selected permission mode updates through its settings owner.
