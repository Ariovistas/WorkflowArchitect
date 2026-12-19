// Regenerates docs/screenshots/*.png from a freshly seeded server: node e2e/run.mjs --project=screenshots
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { PASSWORD, signIn, signOut } from './helpers';

const out = (name: string) => fileURLToPath(new URL(`../docs/screenshots/${name}.png`, import.meta.url));
const sample = (name: string) => fileURLToPath(new URL(`../samples/bpmn/${name}`, import.meta.url));
const shot = async (page: Page, name: string, fullPage = false) => {
  await page.waitForTimeout(350);
  await page.screenshot({ path: out(name), fullPage });
};

/** Saves a reviewable draft of the invoice process as ana: two behaviour changes and two layout edits. */
async function draftInvoiceChange(page: Page): Promise<void> {
  const s = await (await page.request.get('/api/v1/auth/session')).json();
  const d = await (await page.request.get('/api/v1/projects/p1/processes/pr2/draft')).json();
  const model = d.model;
  const swap = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(swap);
    if (x && typeof x === 'object') {
      const o = x as Record<string, unknown>;
      if (o.k === 'lit' && o.value === 10000) return { ...o, value: 25000 };
      return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, swap(v)]));
    }
    return x;
  };
  for (const e of model.edges) if (e.id === 'e_small') e.condition = swap(e.condition);
  for (const n of model.nodes) {
    if (n.id === 'paymentRun') n.config = { ...n.config, durationMs: 900_000 };
    if (n.id === 'markPaid') n.label = 'Mark invoice paid';
  }
  for (const b of model.layout ?? []) if (b.nodeId === 'capture') b.x += 40;
  const r = await page.request.put('/api/v1/projects/p1/processes/pr2/draft', {
    data: { model }, headers: { 'If-Match': `"${d.rev}"`, 'X-CSRF-Token': s.csrfToken, Origin: new URL(page.url()).origin },
  });
  expect(r.ok()).toBeTruthy();
}

test('studio screenshots', async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto('/login');
  await page.getByLabel('Username').fill('rui');
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByText('Demo people').click();
  await shot(page, '01-sign-in');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByText('Signed in as')).toBeVisible();
  await signOut(page);

  await signIn(page, 'ana');
  await expect(page.getByRole('cell', { name: 'Employee onboarding' })).toBeVisible();
  await shot(page, '02-projects');

  await page.goto('/designer/p1/pr1');
  await expect(page.getByRole('heading', { name: 'Purchase request' })).toBeVisible();
  await shot(page, '03-designer');

  await draftInvoiceChange(page);
  await page.goto('/simulation/p1/pr1');
  await page.getByRole('button', { name: 'Run A' }).click();
  await expect(page.getByText('Busiest role').first()).toBeVisible();
  await page.getByRole('button', { name: 'Run B' }).click();
  await expect(page.getByRole('heading', { name: 'B compared with A' })).toBeVisible();
  await shot(page, '05-simulation', true);

  await page.goto('/instances/p1');
  await page.getByLabel('Status filter').selectOption('RUNNING');
  await page.locator('.list button').first().click();
  await expect(page.getByRole('heading', { name: 'History' })).toBeVisible();
  await shot(page, '06-instances');

  await page.goto('/reports/p1');
  await expect(page.getByText('every chain verifies')).toBeVisible();
  await shot(page, '08-reports', true);

  await page.goto('/import/p1');
  await page.getByLabel('BPMN file').setInputFiles(sample('partner-expense-claim.bpmn'));
  await page.getByRole('button', { name: 'Check (dry run)' }).click();
  await expect(page.getByRole('heading', { name: 'Report' })).toBeVisible();
  await page.waitForTimeout(500);
  await shot(page, '09-import');

  await page.goto('/members/p1');
  await expect(page.getByText('What each role can do')).toBeVisible();
  await shot(page, '10-members');
  await signOut(page);

  await signIn(page, 'rui', '/review/p1/pr2');
  await expect(page.getByText('Behaviour (')).toBeVisible();
  await shot(page, '04-review', true);
  await signOut(page);

  await signIn(page, 'pat', '/tasks/p1');
  await expect(page.getByRole('heading', { name: 'My tasks' })).toBeVisible();
  await page.waitForTimeout(400);
  await shot(page, '07-inbox');
});
