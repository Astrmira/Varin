import { isChatContentWidth } from '@varin/application-client';
import { DEFAULT_MONO_FONT, DEFAULT_UI_FONT, isMonoFontOption, isUiFontOption, type MonoFontOption, type UiFontOption } from '@/lib/fontOptions';
import type { DesktopSettings } from '@/lib/desktop';
import { getSafeStorage } from '@/stores/utils/safeStorage';

export const DEVICE_PREFERENCES_STORAGE_KEY = 'varin.device-preferences.v1';

const boolean = (value: unknown) => typeof value === 'boolean';
const finite = (value: unknown) => typeof value === 'number' && Number.isFinite(value);
const oneOf = (...options: string[]) => (value: unknown) => typeof value === 'string' && options.includes(value);

const fields = {
  autoSaveEnabled: boolean,
  chatContentWidth: isChatContentWidth,
  desktopWindowControlsPosition: oneOf('left', 'right'),
  desktopWindowControlsStyle: oneOf('classic', 'traffic-lights'),
  diffLayoutPreference: oneOf('dynamic', 'inline', 'side-by-side'),
  editorFontSize: finite,
  expandedEditorToolbar: boolean,
  fontSize: finite,
  gitChangesViewMode: oneOf('flat', 'tree'),
  inputBarOffset: finite,
  mobileKeyboardMode: oneOf('native', 'resize-content'),
  nativeNotificationsEnabled: boolean,
  notificationMode: oneOf('always', 'hidden-only'),
  monoFont: isMonoFontOption,
  padding: finite,
  cornerRadius: finite,
  terminalFontSize: finite,
  uiFont: isUiFontOption,
} satisfies Partial<Record<keyof DesktopSettings, (value: unknown) => boolean>>;

export type DevicePreferenceKey = keyof typeof fields;
export type DevicePreferences = Omit<Pick<DesktopSettings, DevicePreferenceKey>, 'monoFont' | 'uiFont'> & {
  monoFont?: MonoFontOption;
  uiFont?: UiFontOption;
};
type DeviceKey = DevicePreferenceKey;
const keys = Object.keys(fields) as DeviceKey[];
export const isDevicePreferenceKey = (value: string): value is DevicePreferenceKey => Object.hasOwn(fields, value);

const object = (value: unknown): Record<string, unknown> => (
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
);

export const readDevicePreferences = (data: unknown): DevicePreferences => {
  const source = object(data);
  const values: Record<string, unknown> = {};
  for (const key of keys) {
    const value = source[key] === null && key === 'monoFont' ? DEFAULT_MONO_FONT
      : source[key] === null && key === 'uiFont' ? DEFAULT_UI_FONT : source[key];
    if (fields[key](value)) values[key] = value;
  }
  if (typeof values.fontSize === 'number') values.fontSize = Math.max(50, Math.min(200, values.fontSize));
  if (typeof values.padding === 'number') values.padding = Math.max(50, Math.min(200, values.padding));
  if (typeof values.terminalFontSize === 'number') values.terminalFontSize = Math.max(9, Math.min(52, Math.round(values.terminalFontSize)));
  if (typeof values.editorFontSize === 'number') values.editorFontSize = Math.max(9, Math.min(32, Math.round(values.editorFontSize)));
  return values;
};

type StoredDevicePreferences = {
  values: DevicePreferences;
  importedHost: boolean;
};

const readStored = (): StoredDevicePreferences => {
  try {
    const raw = object(JSON.parse(getSafeStorage().getItem(DEVICE_PREFERENCES_STORAGE_KEY) ?? '{}'));
    return { values: readDevicePreferences(raw.values), importedHost: raw.importedHost === true };
  } catch {
    return { values: {}, importedHost: false };
  }
};

const writeStored = (stored: StoredDevicePreferences): void => {
  getSafeStorage().setItem(DEVICE_PREFERENCES_STORAGE_KEY, JSON.stringify(stored));
};

export const omitDevicePreferences = <T extends object>(values: T): Omit<T, DeviceKey> => {
  const host = { ...values };
  for (const key of keys) Reflect.deleteProperty(host, key);
  return host;
};

export const hydrateDevicePreferences = (legacy: unknown): DevicePreferences => {
  const stored = readStored();
  const legacyValues = readDevicePreferences(legacy);
  // The viewport used a separate early-start key before the device settings owner.
  const keyboardMode = getSafeStorage().getItem('varin.mobileKeyboardMode');
  if (keyboardMode === 'native' || keyboardMode === 'resize-content') {
    legacyValues.mobileKeyboardMode ??= keyboardMode;
  }
  if (keys.every(key => !Object.hasOwn(legacyValues, key) || Object.hasOwn(stored.values, key))) return stored.values;
  const values = { ...legacyValues, ...stored.values };
  writeStored({ ...stored, values });
  return values;
};

export const importHostDevicePreferences = (host: DesktopSettings): DevicePreferences => {
  const stored = readStored();
  if (stored.importedHost) return {};
  const missing = readDevicePreferences(Object.fromEntries(
    Object.entries(readDevicePreferences(host)).filter(([key]) => !Object.hasOwn(stored.values, key)),
  ));
  writeStored({ values: { ...missing, ...stored.values }, importedHost: true });
  return missing;
};

export const saveDevicePreferences = (patch: unknown): DevicePreferences => {
  const values = readDevicePreferences(patch);
  if (Object.keys(values).length > 0) {
    const stored = readStored();
    if (keys.some(key => Object.hasOwn(values, key) && values[key] !== stored.values[key])) {
      writeStored({ ...stored, values: { ...stored.values, ...values } });
    }
  }
  return values;
};

export const saveChangedDevicePreferences = (current: DevicePreferences, previous: DevicePreferences): void => {
  const changes: Array<readonly [DeviceKey, unknown]> = [];
  for (const key of keys) {
    const value = current[key];
    if (value !== previous[key]) changes.push([key, value]);
  }
  if (changes.length > 0) saveDevicePreferences(Object.fromEntries(changes));
};
