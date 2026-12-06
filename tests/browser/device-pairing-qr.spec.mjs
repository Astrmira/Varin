import { createRequire } from 'node:module';
import sharp from 'sharp';
import { test, expect } from './fixtures.mjs';

const requireUi = createRequire(new URL('../../packages/ui/package.json', import.meta.url));
const decodeQr = requireUi('jsqr');

// The test supplies pairing responses and captures settled pixels.
test.use({ serviceWorkers: 'block', reducedMotion: 'reduce' });

async function scan(page, locator) {
  await expect(locator).toBeInViewport({ ratio: 1 });
  const bounds = await locator.boundingBox();
  const screenshot = await page.screenshot({ clip: bounds });
  const { data, info } = await sharp(screenshot).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { link: decodeQr(new Uint8ClampedArray(data), info.width, info.height)?.data, width: bounds.width };
}

test('a dense device pairing code scans at both sizes and enlarging keeps the same invitation', async ({ page, product }) => {
  const lan = 'http://192.0.2.25:57123';
  const publicUrl = 'https://desktop.pairing.example';
  const serverId = 'pairing-fixture-host';
  const hostEncPubJwk = { kty: 'EC', crv: 'P-256', x: 'a'.repeat(43), y: 'b'.repeat(43) };
  const pairing = { id: 'fixture-invitation', secret: 'fixture-invitation-secret', expiresAt: new Date(Date.now() + 120_000).toISOString() };
  let invitations = 0;
  await page.route('**/api/client-auth/pairing/transports', route => route.fulfill({
    json: { local: product.url, lan, external: publicUrl, lanListening: true, relayAvailable: true },
  }));
  await page.route('**/api/client-auth/pairing/sessions', route => {
    if (route.request().method() !== 'POST') return route.fallback();
    invitations += 1;
    return route.fulfill({ status: 201, json: { pairing, server: { label: 'Pairing fixture', serverId, candidates: [
      { type: 'lan', url: lan, priority: 10 },
      { type: 'tunnel', url: publicUrl, priority: 20 },
      ...['north', 'south', 'east', 'west'].map(region => ({
        type: 'relay', serverId, hostEncPubJwk, relayUrl: `wss://${region}.relay.pairing.example/tunnel`,
        region, entryName: `Relay ${region}`, entryId: region, priority: 30,
      })),
    ] } } });
  });
  await page.goto(`${product.url}/?settings=remote-access`);
  const addDevice = page.getByRole('button', { name: 'Add a device', exact: true });
  await expect(addDevice).toBeVisible();
  await expect(page.locator('.varin-splash:visible')).toHaveCount(0);
  await expect(page.locator('.workbench-settings-lattice:visible')).toHaveCount(0);
  await addDevice.click();
  const invite = page.getByRole('dialog', { name: 'Add a device' });
  const enlarge = invite.getByRole('button', { name: 'Enlarge QR code' });
  const preview = enlarge.locator('img');
  const { link, width: previewSize } = await scan(page, preview);
  expect(link?.startsWith('varin://connect?v=2&p=')).toBe(true);
  const payload = JSON.parse(Buffer.from(new URL(link).searchParams.get('p'), 'base64url'));
  expect(payload.pairingId).toBe(pairing.id);
  await enlarge.click();
  const zoom = page.getByRole('dialog', { name: 'Varin connection QR code' });
  const image = zoom.getByRole('img', { name: 'Varin connection QR code' });
  const enlarged = await scan(page, image);
  expect(enlarged.width).toBeGreaterThan(previewSize * 1.5);
  expect(enlarged.link).toBe(link);

  await page.setViewportSize({ width: 900, height: 430 });
  const settings = page.locator('[data-settings-view]');
  await expect(settings).toHaveAttribute('data-settings-layout', 'narrow');
  await expect.poll(() => settings.evaluate(shell => shell.clientWidth - shell.querySelector(':scope > .sk-canvas').clientWidth)).toBe(0);
  expect((await scan(page, image)).link).toBe(link);
  await page.keyboard.press('Escape');
  await expect(zoom).toBeHidden();
  await expect(enlarge).toBeFocused();
  await expect(invite.getByRole('button', { name: 'Copy connection link' })).toBeVisible();
  expect(invitations).toBe(1);
  await invite.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(invite).toBeHidden();
  await page.close();
});
