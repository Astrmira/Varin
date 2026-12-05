import { test, expect } from './fixtures.mjs';

test('a Bot conversation keeps its own recall and write settings from the draft through reload', async ({ page, product }) => {
  const primary = await page.request.post(`${product.url}/api/harness/bots/primary`);
  expect(primary.ok()).toBeTruthy();
  const { bot } = await primary.json();
  const path = `${product.url}/api/harness/bots/${encodeURIComponent(bot.id)}`;
  const sessions = async () => {
    const response = await page.request.get(`${path}/sessions`);
    expect(response.ok()).toBeTruthy();
    return (await response.json()).sessions;
  };
  const existing = new Set((await sessions()).map(session => session.identity.threadId));
  const input = 'Use printed receipts during this fixture trip.';
  const reply = () => page.locator('.conversation-timeline-surface').getByText('I will use printed receipts for this trip.', { exact: true });
  const respond = (message, replyText, understanding) => product.provider.respond(message, ({ input: request, event }) => {
    const organization = request.messages.some(message => String(message.content).includes('updating the Bot'));
    const body = organization && JSON.parse(request.messages.findLast(message => message.role === 'user').content);
    event({ content: organization ? JSON.stringify({
      labels: Object.fromEntries(body.understanding.map(row => [row.id, 'holds'])),
      revised: [], merged: [], new: understanding ? [{ owner: 'bot', text: understanding, trigger: 'fixture trip expenses' }] : [],
    }) : replyText });
  });
  const privateMemory = 'The current trip uses printed receipts.';
  respond(input, 'I will use printed receipts for this trip.', privateMemory);
  await page.goto(product.url);
  const menu = page.locator('.bot-stage-menu button').first();
  const switcher = page.locator('[data-varin-workbench-switcher]');
  await expect(menu.or(switcher).first()).toBeVisible({ timeout: 30_000 });
  if (await switcher.isVisible() && !(await switcher.getAttribute('aria-label'))?.endsWith(': Varin')) {
    await switcher.click();
    await page.getByRole('menuitemradio', { name: 'Varin', exact: true }).click();
  }
  await expect(menu).toBeVisible({ timeout: 30_000 });
  await menu.click();
  await page.getByRole('menuitem', { name: 'New conversation with memory options' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('switch', { name: 'Recall shared memory' })).toBeChecked();
  await dialog.getByRole('switch', { name: 'Recall shared memory' }).click();
  await dialog.getByRole('switch', { name: 'Write to shared memory' }).click();
  await dialog.getByRole('button', { name: 'New conversation', exact: true }).click();
  await page.locator('.cm-content[contenteditable=true]').fill(input);
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(reply()).toBeVisible({ timeout: 30_000 });
  const session = (await sessions()).find(value => !existing.has(value.identity.threadId));
  expect(session).toBeDefined();
  const settings = `${path}/sessions/${encodeURIComponent(session.identity.threadId)}/memory-settings`;
  const state = async () => {
    const result = await page.request.get(settings);
    expect(result.ok()).toBeTruthy();
    return result.json();
  };
  expect(await state()).toEqual({ recallShared: false, writeShared: false });
  await menu.click();
  await page.getByRole('menuitem', { name: 'New conversation', exact: true }).click();
  const second = 'A different fixture conversation.';
  respond(second, 'This starts a separate conversation.');
  await page.locator('.cm-content[contenteditable=true]').fill(second);
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.locator('.conversation-timeline-surface').getByText('This starts a separate conversation.', { exact: true })).toBeVisible();
  const records = async (owner) => {
    const result = await page.request.get(`${path}/memory${owner}`);
    expect(result.ok()).toBeTruthy();
    return (await result.json()).items;
  };
  const sessionScope = `?scope=session&threadId=${encodeURIComponent(session.identity.threadId)}`;
  await expect.poll(async () => (await records(sessionScope))
    .map(row => row.content), { timeout: 25_000 }).toContain(privateMemory);
  expect((await records('')).map(row => row.content)).not.toContain(privateMemory);
  await page.reload();
  await expect(menu).toBeVisible({ timeout: 30_000 });
  expect(await state()).toEqual({ recallShared: false, writeShared: false });

  const row = page.locator(`[data-sidebar-row="session:${session.identity.threadId}:${session.identity.branchId}"]`);
  const openSessions = page.getByRole('button', { name: 'Open sessions' });
  const revealSessions = async () => {
    if (await row.evaluate(element => Boolean(element.closest('[inert]')))) await openSessions.click();
  };
  await revealSessions();
  await row.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Conversation memory' }).click();
  await dialog.getByRole('switch', { name: 'Write to shared memory' }).click();
  await expect.poll(state).toEqual({ recallShared: false, writeShared: true });
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await revealSessions();
  await row.click();
  await expect(reply()).toBeVisible();

  const sharedInput = 'Separate note about the policy for reimbursing train rides.';
  const sharedMemory = 'Train ticket fares may be reimbursed.';
  respond(sharedInput, 'Train fares are covered.', sharedMemory);
  await page.locator('.cm-content[contenteditable=true]').fill(sharedInput);
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.locator('.conversation-timeline-surface').getByText(/^(Train fares are covered\.|Browser regression)$/)).toBeVisible();
  await menu.click();
  await page.getByRole('menuitem', { name: 'New conversation', exact: true }).click();
  const last = 'Open a new fixture conversation after changing memory settings.';
  respond(last, 'The final fixture conversation is open.');
  await page.locator('.cm-content[contenteditable=true]').fill(last);
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.locator('.conversation-timeline-surface').getByText(/^(The final fixture conversation is open\.|Browser regression)$/)).toBeVisible();
  await expect.poll(async () => (await records('')).map(item => item.content), { timeout: 25_000 }).toContain(sharedMemory);
  await expect.poll(async () => (await records(sessionScope)).map(item => item.content), { timeout: 25_000 }).toContain(sharedMemory);
  expect((await records('')).map(item => item.content)).not.toContain(privateMemory);
});
