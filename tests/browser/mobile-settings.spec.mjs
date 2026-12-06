import { test, expect } from './fixtures.mjs';

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

test('mobile settings restore search and drafts through drill-down and keep the directory on tablets', async ({ page, product }) => {
  await page.goto(product.url);
  const open = page.locator('[data-varin-settings-origin="open"]:visible').first();
  const sessionDirectory = page.getByRole('button', { name: 'Open sessions and projects', exact: true });
  await expect(open.or(sessionDirectory).first()).toBeVisible({ timeout: 30_000 });
  if (!await open.isVisible()) {
    await sessionDirectory.tap();
  }
  await open.tap();
  const settings = page.locator('[data-settings-view]');
  const directory = settings.getByRole('navigation', { name: 'Settings sections' });
  const search = directory.getByRole('textbox', { name: 'Search settings' });
  await expect(settings).toHaveAttribute('data-mobile-settings', 'phone');
  await expect(directory.getByRole('button', { name: /Connected Varin service/ })).toBeVisible();
  await search.fill('Interface motion');
  const result = directory.getByRole('button', { name: /^Interface motion/ });
  await result.tap();
  const motion = settings.locator('[data-settings-item="appearance.motion"]');
  await expect(motion).toBeFocused();
  await motion.tap();
  await expect(settings.getByRole('heading', { name: 'Interface motion', exact: true })).toBeVisible();
  const motionPanel = settings.locator('[data-settings-panel="appearance.motion"]');
  await expect(motionPanel).toBeVisible();
  await motionPanel.locator('label').filter({ has: page.getByRole('radio', { name: /^Off\b/ }) }).tap();
  await expect(motionPanel.getByRole('radio', { name: /^Off\b/ })).toBeChecked();
  await expect(page.locator('html')).toHaveAttribute('data-motion', 'off');
  await page.goBack();
  await expect(motion).toBeFocused();
  await page.goBack();
  await expect(search).toHaveValue('Interface motion');
  await expect(result).toBeFocused();
  await search.fill('');

  await directory.getByRole('button', { name: 'Model services', exact: true }).tap();
  const provider = settings.getByRole('button', { name: 'Local fixture', exact: true });
  await provider.tap();
  await expect(settings.getByRole('heading', { name: 'Local fixture', exact: true })).toHaveCount(1);
  const name = settings.getByRole('textbox', { name: 'Name', exact: true });
  await name.fill('Unsaved model service');
  const save = settings.locator('.sk-dock.on').getByRole('button', { name: 'Save', exact: true });
  await expect(save).toBeVisible();
  await page.goBack();
  const draft = page.getByRole('dialog', { name: 'Save your changes?' });
  await expect(draft).toBeVisible();
  await draft.getByRole('button', { name: 'Discard changes', exact: true }).tap();
  await expect(provider).toBeFocused();
  await provider.tap();
  await expect(name).toHaveValue('Local fixture');
  await name.fill('Renamed fixture');
  await save.tap();
  await expect(settings.getByRole('heading', { name: 'Renamed fixture', exact: true })).toBeVisible();
  await page.goBack();
  await expect(settings.getByRole('button', { name: 'Renamed fixture', exact: true })).toBeFocused();
  await page.goBack();
  await expect(directory).toBeVisible();

  await page.setViewportSize({ width: 1024, height: 820 });
  await expect(settings).toHaveAttribute('data-mobile-settings', 'tablet');
  await directory.getByRole('button', { name: /^Appearance\b/ }).tap();
  await expect(settings.getByRole('heading', { name: 'Appearance', exact: true })).toHaveCount(1);
  await expect(search).toBeVisible();
  await expect(directory.getByRole('button', { name: /^Appearance\b/ })).toHaveAttribute('aria-current', 'page');
  await expect(settings.locator('main')).toBeVisible();
});
