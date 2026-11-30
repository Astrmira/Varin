import { expect, it } from 'vitest';
import { collectComposerDrop } from './dataTransfer';

it('keeps a dropped folder separate from the empty File that Chromium also exposes', () => {
  const directory = { name: 'reports', isDirectory: true };
  const placeholder = new File([], 'reports', { type: '' });
  const file = new File([], 'empty.txt', { type: 'text/plain' });
  const drop = {
    files: [placeholder, file],
    items: [
      { kind: 'file', webkitGetAsEntry: () => directory, getAsFile: () => placeholder },
      { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: false }), getAsFile: () => file },
    ],
  } as unknown as DataTransfer;
  expect(collectComposerDrop(drop)).toEqual({ files: [file], directories: [{ entry: directory, file: placeholder }] });
});
