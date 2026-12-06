import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkInventory } from './test-inventory.mjs';

const portable = { portable: ['host.test.ts'], native: ['owner.native.test.ts'] };
const expected = Object.values(portable).flat();

test('primary ownership is exhaustive and OS checks may re-run only their own subset', () => {
  checkInventory(expected, portable, {
    windowsNative: { parent: 'native', collected: ['owner.native.test.ts'] },
  });
  assert.throws(() => checkInventory(expected, portable, {
    windowsNative: { parent: 'native', collected: ['host.test.ts'] },
  }), /not in primary lane native/u);
});

test('fails closed when a config hides a test or runs native work in the portable lane', () => {
  assert.throws(
    () => checkInventory([...expected, 'new.smoke.test.ts'], portable, {}),
    /new\.smoke\.test\.ts: no primary test lane/u,
  );
  assert.throws(
    () => checkInventory(expected, { ...portable, portable: expected }, {}),
    /owner\.native\.test\.ts: collected by portable and native/u,
  );
});
