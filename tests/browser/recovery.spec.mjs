import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test, expect } from './fixtures.mjs';

test('reopening a file in Monaco follows both a round restore and its undo', async ({ page, product }) => {
  const filename = 'bulletin.txt';
  const bulletin = path.join(product.workspace, filename);
  const neighbour = path.join(product.workspace, 'neighbour.txt');
  await writeFile(bulletin, 'Exhibition time: 14:00\n');
  await writeFile(neighbour, 'Neighbour is unchanged.\n');
  const prompt = 'Change the browser fixture bulletin';
  let editResult;
  product.provider.respond(prompt, ({ input, event }) => {
    const tool = input.messages.findLast(message => message.role === 'tool');
    const calls = input.messages.flatMap(message => message.tool_calls ?? []);
    if (calls.some(call => call.function.name === 'file_write')) {
      event({ content: 'The bulletin now says 15:30.' });
      return;
    }
    if (calls.some(call => call.function.name === 'file_edit')) {
      editResult = tool?.content;
      event({ tool_calls: [{ index: 0, id: 'browser-file_write', type: 'function', function: {
        name: 'file_write', arguments: JSON.stringify({ path: 'work-rail.md', content: 'First line\nSecond line\n' }),
      } }] });
      return 'tool_calls';
    }
    const fileRead = calls.some(call => call.function.name === 'file_read');
    const name = fileRead ? 'file_edit' : 'file_read';
    const args = fileRead
      ? { ref: JSON.stringify(tool?.content).match(/file:\d+/)?.[0], edits: [{ oldText: '14:00', newText: '15:30' }] }
      : { path: filename };
    if (fileRead && !args.ref) throw new Error(`file_read did not return a file reference: ${JSON.stringify(tool?.content)}`);
    event({ tool_calls: [{ index: 0, id: 'browser-' + name, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
    return 'tool_calls';
  });

  await page.goto(product.url);
  await page.getByRole('button', { name: /^Mode:/ }).click();
  await page.getByRole('menuitemradio', { name: 'Workbench', exact: true }).click();
  const project = page.getByRole('treeitem').filter({ has: page.getByRole('button', { name: 'Browser workspace', exact: true }) });
  await project.hover();
  await project.getByRole('button', { name: 'New in Browser workspace', exact: true }).click();
  await page.locator('.cm-content[contenteditable="true"]').fill(prompt);
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.locator('[data-conversation-message-role="assistant"]').getByText('The bulletin now says 15:30.', { exact: true })).toBeVisible({ timeout: 30_000 });
  expect(await readFile(bulletin, 'utf8'), JSON.stringify(editResult)).toContain('15:30');
  const summary = page.getByRole('region', { name: 'Edited 2 files' });
  await expect(summary).toContainText('bulletin.txt');
  await expect(summary).toContainText('+3−1');
  await expect(summary.getByRole('button', { name: /work-rail\.md/ })).toContainText('+2−0');
  const work = page.getByRole('button', { name: /^Worked.*3 steps/ });
  await expect(work).toHaveAttribute('aria-expanded', 'false');
  await work.click();
  await expect(page.getByRole('button', { name: /Create work-rail\.md.*\+2.*−0/ })).toBeVisible();
  const edit = page.getByRole('button', { name: /^Edit bulletin\.txt/ });
  await expect(edit).toHaveAttribute('aria-expanded', 'false');
  await edit.click();
  const fileStep = page.locator('[data-conversation-file-preview="bulletin.txt"][data-phase="applied"]').first();
  await expect(fileStep.getByRole('region')).toContainText('15:30');
  const raw = fileStep.getByRole('button', { name: 'Invocation details', exact: true });
  await expect(fileStep.getByText('file_edit', { exact: true })).toHaveCount(0);
  await raw.click();
  await expect(fileStep.getByText('file_edit', { exact: true })).toBeVisible();
  await work.click();

  await page.getByRole('button', { name: 'Expand panel icons' }).click();
  const surfaces = page.getByRole('navigation', { name: 'Panel surfaces' });
  const show = async name => {
    const button = surfaces.getByRole('button', { name, exact: true });
    if (await button.getAttribute('aria-pressed') !== 'true') await button.click();
  };
  const timeline = page.getByRole('region', { name: 'File timeline' });
  const editor = page.locator('.monaco-editor .view-lines');
  const close = () => page.getByRole('button', { name: `Close ${filename} tab`, exact: true }).click();
  const open = async expected => {
    await show('Files');
    await page.getByRole('button', { name: filename, exact: true }).click();
    await expect(editor).toContainText(expected);
  };
  await open('15:30');
  await close();
  await show('Recovery');
  await timeline.getByRole('button', { name: /Actions for/ }).click();
  await page.getByRole('menuitem', { name: 'Restore to round start' }).click();
  await expect.poll(() => readFile(bulletin, 'utf8')).toContain('14:00');
  await open('14:00');
  await close();

  await show('Recovery');
  await timeline.getByRole('button', { name: 'Recovery actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Recovery history', exact: true }).click();
  await timeline.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect.poll(() => readFile(bulletin, 'utf8')).toContain('15:30');
  await open('15:30');
  expect(await readFile(neighbour, 'utf8')).toBe('Neighbour is unchanged.\n');

  await editor.locator('.view-line').first().click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.insertText('Saved in Monaco.');
  await page.keyboard.press('ControlOrMeta+s');
  await expect.poll(() => readFile(bulletin, 'utf8')).toContain('Saved in Monaco.');
  await page.close();
});
