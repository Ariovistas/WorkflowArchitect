import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { PASSWORD, signIn, signOut } from './helpers';

const sample = (name: string) => fileURLToPath(new URL(`../samples/bpmn/${name}`, import.meta.url));

test('pages need a session, and a wrong password is refused', async ({ page }) => {
  await page.goto('/reports/p1');
  await expect(page).toHaveURL(/\/login\?next=/);
  await page.getByLabel('Username').fill('ana');
  await page.getByLabel('Password').fill('not-the-password');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('alert')).toContainText('Wrong username or password');
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/reports\/p1$/);
  await expect(page.getByRole('heading', { name: 'Reports' })).toBeVisible();
});

test('a designer drafts a process and a different reviewer approves and publishes it', async ({ page }) => {
  await signIn(page, 'hana');
  const card = page.getByRole('region', { name: 'People Ops (demo)' });
  await card.getByLabel('New process name').fill('Leave request (night shift)');
  await card.getByLabel('Template').selectOption('leave');
  await card.getByRole('button', { name: 'Add' }).click();
  const row = card.getByRole('row', { name: /Leave request \(night shift\)/ });
  await expect(row).toBeVisible();
  await row.getByRole('link', { name: 'Review' }).click();
  await expect(page.getByText('Ask a reviewer or an admin')).toBeVisible();
  const reviewUrl = new URL(page.url()).pathname;
  await signOut(page);

  await signIn(page, 'rui', reviewUrl);
  await expect(page.getByText('Ready to publish as version 1')).toBeVisible();
  await page.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByRole('status')).toContainText('Approved this revision');
  await page.getByRole('button', { name: 'Publish v1' }).click();
  await expect(page.getByRole('status')).toContainText('Published version 1');
  await expect(page.getByText('v1 by rui')).toBeVisible();
});

test('the author cannot approve their own revision', async ({ page }) => {
  await signIn(page, 'ana', '/review/p1/pr2');
  await expect(page.getByText('Ask a reviewer or an admin')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);
});

test('a requester starts a case and the manager sees the decision task', async ({ page }) => {
  await signIn(page, 'pat', '/instances/p1');
  await page.getByLabel('Process').selectOption({ label: 'Purchase request (v2)' });
  await page.getByRole('button', { name: 'Start' }).click();
  await expect(page.getByRole('status')).toContainText('Started case');

  await page.goto('/tasks/p1');
  const card = page.locator('section.card', { hasText: 'Fill purchase request' }).filter({ has: page.getByRole('button', { name: 'Claim' }) }).first();
  await card.getByRole('button', { name: 'Claim' }).click();
  const form = page.locator('section.card', { hasText: 'Fill purchase request' }).filter({ has: page.getByRole('button', { name: 'Complete' }) }).first();
  await form.getByLabel('Item').fill('Ergonomic chair');
  await form.getByLabel('Amount (whole rupees)').fill('4200');
  await form.getByRole('button', { name: 'Complete' }).click();
  await expect(page.getByRole('status')).toContainText('Completed "Fill purchase request"');
  await signOut(page);

  await signIn(page, 'mo', '/tasks/p1');
  await expect(page.locator('section.card', { hasText: 'Ergonomic chair' })).toContainText('Manager decision');
});

test('an admin reassigns an open task with a reason', async ({ page }) => {
  await signIn(page, 'ana', '/instances/p1');
  await page.getByLabel('Status filter').selectOption('RUNNING');
  await page.locator('.list button').first().click();
  const reassign = page.getByRole('button', { name: 'Reassign' }).first();
  await expect(reassign).toBeVisible();
  await reassign.click();
  const who = page.getByLabel('Reassign to');
  const options = await who.locator('option').allTextContents();
  test.skip(options.length < 2, 'no eligible person for this task in the seeded history');
  await who.selectOption({ index: 1 });
  await page.getByLabel('Reason for reassigning').fill('Covering while the assignee is away');
  await page.getByRole('button', { name: 'Reassign', exact: true }).last().click();
  await expect(page.getByRole('status')).toContainText('Reassigned');
});

test('reports show observed numbers and a verified audit trail', async ({ page }) => {
  await signIn(page, 'obs', '/reports/p1');
  await expect(page.getByText('cases', { exact: true })).toBeVisible();
  await expect(page.getByText('every chain verifies')).toBeVisible();
  await expect(page.getByRole('img', { name: /Observed cycle time/ })).toBeVisible();
  const csv = await page.request.get('/api/v1/projects/p1/reports/instances.csv');
  expect(csv.ok()).toBeTruthy();
  expect((await csv.text()).split('\r\n')[0]).toContain('instance_id');
});

test('BPMN import explains what it cannot carry over, then imports a clean file', async ({ page }) => {
  await signIn(page, 'ana', '/import/p1');
  await page.getByLabel('BPMN file').setInputFiles(sample('unsafe-entity.bpmn'));
  await expect(page.getByLabel('Or paste the XML')).not.toHaveValue('');
  await page.getByRole('button', { name: 'Check (dry run)' }).click();
  await expect(page.getByText('Nothing was saved')).toBeVisible();

  await page.getByLabel('Or paste the XML').fill(readFileSync(sample('purchase-request.bpmn'), 'utf8'));
  await page.getByRole('button', { name: 'Check (dry run)' }).click();
  await expect(page.getByText(/^\s*Ready:/)).toBeVisible();
  await page.getByLabel('Process name (optional)').fill('Imported purchase request');
  await page.getByRole('button', { name: 'Import as a new draft' }).click();
  await expect(page).toHaveURL(/\/designer\/p1\/pr\d+$/);
  await expect(page.getByRole('heading', { name: 'Imported purchase request' })).toBeVisible();
});

test('members: an admin changes a role and the change shows at once', async ({ page }) => {
  await signIn(page, 'ana', '/members/p1');
  await page.getByLabel('Role for Lee Deputy Manager').selectOption('observer');
  await expect(page.getByRole('status')).toContainText('Lee Deputy Manager is now observer');
  await page.getByLabel('Role for Lee Deputy Manager').selectOption('participant');
  await expect(page.getByRole('status')).toContainText('is now participant');
});
