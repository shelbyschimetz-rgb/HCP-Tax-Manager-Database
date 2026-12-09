// Fake-array check of Churn.read(): no Google services, no data.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert';
const src = fs.readFileSync(new URL('../src/server/Churn.js', import.meta.url), 'utf8');
function readWith(values) {
  const ctx = {
    AppError: class extends Error {}, getProp_: () => 'x', PROP: {}, DEFAULTS: {},
    SpreadsheetApp: { openById: () => ({ getSheetByName: () => ({ getDataRange: () => ({ getValues: () => values }) }) }) },
  };
  vm.createContext(ctx);
  vm.runInContext(src + '\nthis.Churn = Churn;', ctx);
  return Array.from(ctx.Churn.read().map((c) => c.org_id + ':' + c.lost_cases)).sort();
}
const H = ['DATE_TIME_OPENED', 'CASE_NUMBER', 'STATUS', 'ACCOUNT_NAME', 'ORG_ID'];
// newest-first, like Tax Detach
const detach = [H,
  ['12/3/2026 1:53 PM', 1, 'Closed - Saved', 'A', 100],      // saved newer than lost -> not churned
  ['11/1/2026 9:00 AM', 2, 'Closed - Canceled', 'A', 100],
  ['10/1/2026 9:00 AM', 3, 'Closed - Canceled', 'B', 200],   // saved older than lost -> churned
  ['9/1/2026 9:00 AM', 4, 'Closed - Saved', 'B', 200],
  [new Date(2026, 8, 5), 5, 'Closed - Canceled', 'C', 300],  // Date object, two losses
  ['8/5/2026 9:00 AM', 6, 'Closed - Canceled', 'C', 300],
  ['8/1/2026 9:00 AM', 7, 'Closed', 'D', 400],               // plain closed ignored
  ['8/1/2026 9:00 AM', 8, 'To Be Churned', 'E', 500],        // information only
  ['7/1/2026 9:00 AM', 9, 'In Progress', 'F', 600],          // ignored
  ['6/2/2026 9:00 AM', 10, 'To Be Churned', 'G', 700],       // saved newer -> not churned
  ['6/3/2026 9:00 AM', 11, 'Closed - Saved', 'G', 700],
];
assert.deepStrictEqual(readWith(detach), ['200:1', '300:2']); // To Be Churned is information only, not a cancellation
// unparsable dates -> newest-first row order fallback
const bad = [H, ['?', 1, 'Closed - Saved', 'A', 100], ['?', 2, 'Closed - Canceled', 'A', 100]];
assert.deepStrictEqual(readWith(bad), []);
// legacy Sub-Status sheet, oldest-first, unchanged
const L = ['Status', 'Sub-Status', 'Org ID'];
const legacy = [L, ['Closed', 'Lost', 1], ['Closed', 'Saved', 1], ['Closed', 'Lost', 2], ['Closed', 'Lost', 2], ['Open', '', 3]];
assert.deepStrictEqual(readWith(legacy), ['2:2']);
console.log('churn read() checks passed');
