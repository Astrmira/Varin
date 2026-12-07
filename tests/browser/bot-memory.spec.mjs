import { test, expect } from './fixtures.mjs';

test('Bot memory keeps private originals isolated and resolves a protected conflict from the memory page', async ({ page, product }) => {
  const primary = await page.request.post(`${product.url}/api/harness/bots/primary`);
  expect(primary.ok()).toBeTruthy();
  const { bot } = await primary.json();
  const path = `${product.url}/api/harness/bots/${encodeURIComponent(bot.id)}`;
  const sessions = async () => {
    const response = await page.request.get(`${path}/sessions`);
    expect(response.ok()).toBeTruthy();
    return (await response.json()).sessions;
  };
  const publishSummary = async (identity, submittedText) => {
    const threads = async (method, fields = {}) => {
      const response = await page.request.post(`${product.url}/api/threads/${method}`, { data: { ...identity, ...fields } });
      expect(response.ok(), await response.text()).toBeTruthy();
      return response.json();
    };
    // Automatic memory organization consumes a published cut of the source conversation.
    let view;
    await expect.poll(async () => {
      view = await threads('snapshot');
      const branch = view.thread.branches.find(branch => branch.branch_id === identity.branchId);
      return branch?.latest_run?.state === 'completed' && !view.activeRun
        && view.history.some(item => item.source === 'user' && item.content.text === submittedText);
    }, { timeout: 30_000 }).toBe(true);
    const job = await threads('context/compact', {
      key: crypto.randomUUID(),
      throughId: view.historyPage.head,
      expectedRevision: view.context.checkpoint?.revision ?? 0,
      model: { providerId: 'fixture', modelId: 'fixture-chat' },
    });
    const runId = job.receipt.run_id;
    await expect.poll(async () => (await threads('snapshot')).context.jobs.find(row => row.run.id === runId)?.run.state)
      .toBe('completed');
    await threads('context/publish', { runId });
  };
  const existing = new Set((await sessions()).map(session => session.identity.threadId));
  const input = 'Use printed receipts during this fixture trip.';
  const reply = () => page.locator('.conversation-timeline-surface').getByText('I will use printed receipts for this trip.', { exact: true });
  const organizationCalls = new Map();
  const respond = (message, replyText, understanding, userUnderstanding) => product.provider.respond(message, ({ input: request, event }) => {
    const organization = request.messages.some(message => String(message.content).includes('updating the Bot'));
    const body = organization && JSON.parse(request.messages.findLast(message => message.role === 'user').content);
    if (organization) organizationCalls.set(message, [...(organizationCalls.get(message) ?? []), body]);
    event({ content: organization ? JSON.stringify({
      labels: Object.fromEntries(body.understanding.map(row => [row.id, 'holds'])),
      revised: [], merged: [], new: [
        ...(understanding ? [{ owner: 'bot', text: understanding, trigger: 'fixture trip expenses' }] : []),
        ...(userUnderstanding ? [{ owner: 'user', text: userUnderstanding, trigger: 'personal travel expenses' }] : []),
      ],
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
  await publishSummary(session.identity, input);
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
  const userMemory = 'The user submits travel expenses after getting home.';
  respond(sharedInput, 'Train fares are covered.', sharedMemory, userMemory);
  await page.locator('.cm-content[contenteditable=true]').fill(sharedInput);
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await publishSummary(session.identity, sharedInput);
  await expect.poll(async () => (await records('')).map(item => item.content), { timeout: 25_000 }).toContain(sharedMemory);
  await expect.poll(async () => (await records(sessionScope)).map(item => item.content), { timeout: 25_000 }).toContain(sharedMemory);
  await expect.poll(async () => (await records('?scope=user')).map(item => item.content), { timeout: 25_000 }).toContain(userMemory);
  expect((await records('')).map(item => item.content)).not.toContain(privateMemory);
  expect(organizationCalls.get(sharedInput)).toHaveLength(1);
  expect(JSON.stringify(organizationCalls.get(sharedInput))).not.toContain(privateMemory);

  const original = (await records('')).find(item => item.content === sharedMemory);
  const protectedText = 'All train ticket fares can be reimbursed.';
  const revisedText = 'Only train fares backed by an original ticket can be reimbursed.';
  const edit = await page.request.post(`${path}/memory/${original.id}`, {
    data: { action: 'correct', content: protectedText, revision: original.revision },
  });
  expect(edit.ok()).toBeTruthy();
  const correction = 'Rail reimbursement now requires the original train ticket.';
  product.provider.respond(correction, ({ input: request, event }) => {
    const organization = request.messages.some(message => String(message.content).includes('updating the Bot'));
    if (!organization) { event({ content: 'I will require a ticket.' }); return; }
    const body = JSON.parse(request.messages.findLast(message => message.role === 'user').content);
    organizationCalls.set(correction, [...(organizationCalls.get(correction) ?? []), body]);
    const row = body.understanding.find(item => item.text === protectedText);
    event({ content: JSON.stringify({
      labels: Object.fromEntries(body.understanding.map(item => [item.id, item === row ? 'revise' : 'holds'])),
      revised: row ? [{ id: row.id, text: revisedText, trigger: 'train reimbursement' }] : [],
      merged: [], new: [],
    }) });
  });
  await page.locator('.cm-content[contenteditable=true]').fill(correction);
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await publishSummary(session.identity, correction);
  await expect.poll(() => organizationCalls.get(correction)?.at(-1)?.understanding.map(item => item.text) ?? [])
    .toContain(protectedText);
  await expect.poll(async () => (await records('')).find(item => item.content === protectedText)?.conflict?.proposal?.text,
    { timeout: 25_000 }).toBe(revisedText);
  await page.getByRole('tab', { name: 'Memory', exact: true }).click();
  const protectedEntry = page.locator('.bot-memory').filter({ hasText: protectedText });
  await protectedEntry.getByRole('button').first().click();
  await expect(protectedEntry.getByRole('button', { name: 'Original conversation for this conflict' })).toBeVisible();
  await protectedEntry.getByRole('button', { name: 'Use the conversation’s understanding' }).click();
  await expect.poll(async () => (await records('')).find(item => item.content === revisedText)).toMatchObject({ origin: 'user' });
});
