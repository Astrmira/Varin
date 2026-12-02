import { test, expect } from './fixtures.mjs';

const composer = page => page.locator('.cm-content[contenteditable="true"]');
const send = page => page.getByRole('button', { name: 'Send message', exact: true });

test('choosing a model in a fresh conversation preserves the draft and sends with that model', async ({ page, product }) => {
  const requests = [];
  const prompt = 'Model selection browser regression';
  product.provider.respond(prompt, ({ input, event }) => {
    requests.push(input.model);
    event({ content: 'Reply from the selected model.' });
  });
  await page.goto(product.url);
  await expect(composer(page)).toBeVisible({ timeout: 30_000 });
  await composer(page).fill(prompt);
  await page.getByRole('button', { name: 'Fixture Chat', exact: true }).click();
  await page.getByText('Fixture Alternate', { exact: true }).click();
  await expect(composer(page)).toHaveText(prompt);
  await expect(page.getByText(/Thread request failed|conversation state changed/i)).toHaveCount(0);

  await send(page).click();
  await expect(page.getByText('Reply from the selected model.', { exact: true })).toBeVisible({ timeout: 30_000 });
  expect(requests).toEqual(['fixture-alternate']);
});

test('a streamed reply follows the viewport again after a reader deliberately returns', async ({ page, product }) => {
  const prompt = 'Stream scrolling browser regression';
  const initial = Array.from({ length: 55 }, (_, index) => `Browser paragraph ${index + 1}.\n\n`).join('');
  const tail = Promise.withResolvers();
  const finish = Promise.withResolvers();
  product.provider.respond(prompt, async ({ event }) => {
    event({ content: initial });
    await tail.promise;
    event({ content: 'Additional output while reading.\n\n' + initial.replaceAll('Browser paragraph', 'Later paragraph') });
    await finish.promise;
    event({ content: 'Stream reached the final paragraph.' });
  });
  try {
    await page.goto(product.url);
    await expect(composer(page)).toBeVisible({ timeout: 30_000 });
    await composer(page).fill(prompt);
    await send(page).click();
    await expect(page.getByText('Browser paragraph 55.', { exact: true })).toBeInViewport({ timeout: 30_000 });

    const paragraph = page.getByText('Browser paragraph 55.', { exact: true });
    await paragraph.hover();
    await page.mouse.wheel(0, -1300);
    const returnToBottom = page.getByRole('button', { name: /^(Scroll to bottom|New reply)$/ });
    await expect(returnToBottom).toBeVisible();
    tail.resolve();
    await expect(page.getByText('Additional output while reading.', { exact: true })).toBeAttached();
    await expect(page.getByText('Additional output while reading.', { exact: true })).not.toBeInViewport();
    await expect(returnToBottom).toBeVisible();

    await returnToBottom.click();
    finish.resolve();
    await expect(page.getByText('Stream reached the final paragraph.', { exact: true })).toBeInViewport();
    await expect(returnToBottom).toBeHidden();
  } finally {
    tail.resolve();
    finish.resolve();
  }
});

test.describe('mobile layout', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test('the conversation drawer covers the composer and closes back to its draft', async ({ page, product }) => {
    await page.goto(product.url);
    const input = composer(page);
    await expect(input).toBeVisible({ timeout: 30_000 });
    await input.fill('Start a mobile conversation');
    await send(page).tap();
    await expect(page.getByText('Browser regression', { exact: true })).toBeVisible({ timeout: 30_000 });
    await input.fill('Draft stays here');
    const sidebar = page.getByRole('button', { name: 'Open sessions and projects', exact: true });
    await sidebar.tap();
    const newConversation = page.getByRole('button', { name: 'New conversation', exact: true }).first();
    await expect(newConversation).toBeVisible();
    await expect.poll(() => input.evaluate(element => {
      const rect = element.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return element.contains(hit);
    })).toBe(false);
    await page.locator('.mobile-room-row[aria-current="page"]').tap();
    await expect(newConversation).toBeHidden();
    await expect(input).toHaveText('Draft stays here');
    await input.tap();
    await expect(input).toBeFocused();
  });
});
