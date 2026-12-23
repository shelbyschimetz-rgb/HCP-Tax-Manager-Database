/**
 * Form smoke test against the dev server (npm run dev). Submits the real forms
 * (New pro, edit pro, notes, New project incl. its "are you sure" prompt, task
 * toggle/add) and FAILS on any uncaught exception, unhandled rejection, console
 * error or red error toast. A missing variable in a click handler (the
 * startWarn bug that made Create pro silently do nothing) is caught here.
 * Run: npm run dev, then node tests/e2e/smoke.mjs (npm run test:e2e runs it).
 */
import fs from 'node:fs';
import { chromium } from 'playwright'; // npm i --no-save playwright
const BASE = process.env.BASE || 'http://localhost:5173/';
const browser = await chromium.launch({ executablePath: process.env.CHROME || (fs.existsSync('/opt/pw-browsers/chromium-1194/chrome-linux/chrome') ? '/opt/pw-browsers/chromium-1194/chrome-linux/chrome' : undefined) });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const problems = [];
page.on('pageerror', (e) => problems.push('uncaught: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error' && !/ERR_CERT|404|favicon/.test(m.text())) problems.push('console error: ' + m.text()); });
let failed = 0;
const step = async (name, fn, { expectErrorToast = false } = {}) => {
  const before = problems.length;
  try {
    await fn();
    await page.waitForTimeout(400);
    const errToast = await page.locator('.tm-toasts .flash.error').allTextContents();
    if (errToast.length && !expectErrorToast) problems.push('error toast: ' + errToast.join(' | '));
    if (problems.length > before) throw new Error(problems.slice(before).join('; '));
    console.log('ok   ' + name);
  } catch (e) { failed++; console.log('FAIL ' + name + ': ' + e.message.split('\n')[0]); }
};
const toastText = (re) => page.locator('.tm-toasts .flash', { hasText: re }).first().waitFor({ timeout: 6000 });

await page.goto(BASE + '#/pros', { waitUntil: 'networkidle' });

await step('New pro: Create pro saves and confirms', async () => {
  await page.getByRole('button', { name: /New pro/ }).click();
  const m = page.locator('.modal, [role=dialog]').last();
  await m.getByPlaceholder('e.g. 749297').fill('981304');
  await m.locator('.wiz-field', { hasText: 'Business name' }).locator('input').fill('GHK Door Solutions');
  await m.getByPlaceholder('e.g. Plumbing').fill('Garage');
  await m.getByPlaceholder('CO').fill('nc');
  await m.getByRole('button', { name: 'Create pro' }).click();
  await toastText(/Created GHK Door Solutions/);
});

await step('New pro: bad Org ID shows a message instead of doing nothing', async () => {
  await page.goto(BASE + '#/pros', { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: /New pro/ }).click();
  const m = page.locator('.modal, [role=dialog]').last();
  await m.getByPlaceholder('e.g. 749297').fill('abc');
  await m.getByRole('button', { name: 'Create pro' }).click();
  await m.locator('.tm-field-error').first().waitFor({ timeout: 3000 });
  await m.getByRole('button', { name: 'Cancel' }).click();
});

await step('New pro: duplicate Org ID shows a visible error (not a silent failure)', async () => {
  await page.getByRole('button', { name: /New pro/ }).click();
  const m = page.locator('.modal, [role=dialog]').last();
  await m.getByPlaceholder('e.g. 749297').fill('981304');
  await m.locator('.wiz-field', { hasText: 'Business name' }).locator('input').fill('GHK again');
  await m.getByRole('button', { name: 'Create pro' }).click();
  await page.locator('.tm-toasts .flash.error', { hasText: /already exists/ }).first().waitFor({ timeout: 6000 });
  await m.getByRole('button', { name: 'Cancel' }).click();
  await page.locator('.tm-toasts .flash.error').first().waitFor({ state: 'detached', timeout: 12000 }); // let it clear
}, { expectErrorToast: true });

await step('Edit pro: inline field saves; note adds', async () => {
  await page.goto(BASE + '#/pros', { waitUntil: 'networkidle' });
  await page.getByText('GHK Door Solutions').first().click();
  await page.locator('.drawer').waitFor();
  await page.locator('.drawer .view-tab', { hasText: 'Pro overview' }).click();
  await page.locator('.drawer .det-main .field', { hasText: 'Vertical' }).locator('.val').click();
  await page.locator('.drawer .tm-inline-input').fill('Garage Doors');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(900);
  await page.locator('.drawer .view-tab', { hasText: 'Notes' }).click();
  await page.locator('.drawer textarea.note-input').fill('smoke note');
  await page.getByRole('button', { name: 'Add note' }).click();
  await page.getByText('smoke note').waitFor();
  await page.keyboard.press('Escape');
});

await step('New project: normal create', async () => {
  await page.goto(BASE + '#/projects', { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: /New project/ }).first().click();
  const m = page.locator('.modal, [role=dialog]').last();
  await m.getByPlaceholder(/Search business name/).fill('GHK');
  await m.locator('.tm-suggest .res').first().click();
  await m.getByRole('button', { name: 'Create project' }).click();
  await toastText(/Created PRJ-/);
});

await step('New project: unusual tax year asks "Are you sure?" then creates', async () => {
  await page.goto(BASE + '#/projects', { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: /New project/ }).first().click();
  const m = page.locator('.modal, [role=dialog]').last();
  await m.getByPlaceholder(/Search business name/).fill('GHK');
  await m.locator('.tm-suggest .res').first().click();
  await m.locator('input[type=number]').fill('2019');
  await m.getByRole('button', { name: 'Create project' }).click();
  const ask = page.getByRole('button', { name: 'Yes, that is right' });
  await ask.waitFor({ timeout: 4000 });
  await ask.click();
  await toastText(/Created PRJ-/);
});

await step('Prior-year dependency: later year shows "waiting on" pill and banner; oldest year does not', async () => {
  await page.goto(BASE + '#/projects', { waitUntil: 'networkidle' });
  // GHK now has TY2019 (open) and a newer year (the default for today's date), so the newer one waits on 2019.
  const waiting = page.locator('tbody tr', { hasText: 'GHK Door Solutions' }).filter({ has: page.locator('.pill.waiting-prior') }).first();
  await waiting.waitFor({ timeout: 4000 });
  await waiting.click();
  await page.locator('.drawer [data-testid=prior-year-banner]', { hasText: 'TY2019' }).waitFor({ timeout: 4000 });
  await page.keyboard.press('Escape');
  const oldest = page.locator('tbody tr', { hasText: 'GHK Door Solutions' }).filter({ hasText: 'TY2019' }).first();
  await oldest.waitFor();
  if (await oldest.locator('.pill.waiting-prior').count()) throw new Error('the oldest year should not be waiting');
});

await step('Project: toggle a task and add a task', async () => {
  await page.goto(BASE + '#/projects', { waitUntil: 'networkidle' });
  await page.locator('tbody tr', { hasText: 'GHK Door Solutions' }).first().click();
  await page.locator('.drawer .tk-row').first().waitFor();
  await page.locator('.drawer .tk-row:not(.done) .tk-check').first().click();
  await page.waitForTimeout(900);
  await page.getByRole('button', { name: 'Add task' }).click();
  await page.locator('.tk-compose .title-input').fill('smoke task');
  await page.keyboard.press('Enter');
  await page.locator('.drawer .tk-row', { hasText: 'smoke task' }).waitFor();
  await page.keyboard.press('Escape');
});

await browser.close();
console.log(failed ? `\n${failed} smoke step(s) FAILED` : '\nall smoke steps passed, no console errors');
process.exit(failed ? 1 : 0);
