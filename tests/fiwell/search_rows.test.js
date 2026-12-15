// tests/fiwell/search_rows.test.js
//
// Fiwell fork patch: the four limited searches leave out raw_synced_data (see FIWELL.md).
// Run: node tests/fiwell/search_rows.test.js (after npm run build)

process.env.ACTUAL_SERVER_URL = process.env.ACTUAL_SERVER_URL || 'http://test-server';
process.env.ACTUAL_PASSWORD = process.env.ACTUAL_PASSWORD || 'sentinel-pwd-DO-NOT-LEAK';
process.env.ACTUAL_BUDGET_SYNC_ID = process.env.ACTUAL_BUDGET_SYNC_ID || 'unit-test-sync-id';

import assert from 'assert';

const { withoutRawSyncedData } = await import('../../dist/src/lib/fiwell-search-rows.js');

const row = { id: 't1', amount: -1000, account: 'acc-1', raw_synced_data: '{"bank":"payload"}' };
const out = withoutRawSyncedData(row);
assert.ok(!('raw_synced_data' in out), 'raw_synced_data is left out');
assert.deepStrictEqual(out, { id: 't1', amount: -1000, account: 'acc-1' }, 'every other field is kept');
assert.ok('raw_synced_data' in row, 'the input row is not changed');
assert.deepStrictEqual(withoutRawSyncedData({ id: 't2' }), { id: 't2' }, 'a row without the field is unchanged');
console.log('[fiwell-search-rows] 4 passed, 0 failed');
