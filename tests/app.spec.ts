import { test, expect } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Use the sample routine' }).click();
});

test('home removes unused card menus and emphasizes the streak', async ({ page }) => {
  await expect(page.locator('.progress-card .card-heading svg')).toHaveCount(0);
  await expect(page.locator('.foresite-card .focus-top .icon-button')).toHaveCount(0);
  await expect(page.locator('.streak-fire')).toHaveAttribute('width', '28');
  await expect(page.locator('.streak')).toContainText('day streak');
});

test('plan page removes the Gemini badge and consent checkbox', async ({ page }) => {
  await page.getByRole('button', { name: 'Plan', exact: true }).click();
  await expect(page.locator('.ai-powered, .ai-consent')).toHaveCount(0);
});

test('daily completion updates progress and remains saved after reload', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Routine', exact: true }).click();
  await expect(page.locator('.summary-ring')).toHaveText('0%');
  await page.locator('button.check').first().click();
  await expect(page.locator('.summary-ring')).toHaveText('10%');
  await page.reload();
  await page.getByRole('button', { name: 'Routine', exact: true }).click();
  await expect(page.locator('.summary-ring')).toHaveText('10%');
});

test('focus sessions, weekly goals and notes are usable on mobile', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Start a session' }).click();
  await page.getByLabel(/Session length/).selectOption('30');
  await page.getByLabel('What did you work on?').fill('Build the offline launch checklist');
  await page.getByLabel('What moved forward?').fill('Saved the release checklist locally');
  await page.getByRole('button', { name: 'Save session' }).click();
  await expect(page.locator('.streak')).toContainText('1');
  await expect(page.locator('.streak')).toContainText('day streak');
  await page.getByRole('button', { name: 'Routine', exact: true }).click();
  await expect(page.locator('.summary-ring')).toHaveText('10%');
  await page.getByRole('button', { name: 'Goals', exact: true }).click();
  await expect(page.locator('.goal-card')).toHaveCount(4);
  await expect(page.getByText('Build the offline launch checklist')).toBeVisible();
  const movement = page.locator('.goal-card').filter({ hasText: 'Movement sessions' });
  await movement.locator('.quick-add').click();
  await movement.getByRole('button', { name: 'Save' }).click();
  await expect(movement.locator('.goal-count')).toContainText('1');
  await page.getByRole('button', { name: 'Insights', exact: true }).click();
  await expect(page.getByText('Consistency, in context')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test('service worker keeps the app available offline', async ({ page, context }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Routine', exact: true }).click();
  await page.locator('button.check').first().click();
  await page.evaluate(() => navigator.serviceWorker.ready);
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
  await context.setOffline(true);
  await page.reload();
  await expect(page.locator('h1')).toContainText('Good');
  await page.getByRole('button', { name: 'Routine', exact: true }).click();
  await expect(page.locator('.summary-ring')).toHaveText('10%');
  await context.setOffline(false);
});

test('routine templates can be edited without losing prior check-ins', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Routine', exact: true }).click();
  await page.locator('button.check').first().click();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const row = page.locator('.setting-row').filter({ hasText: 'Focus block' }).first();
  await row.getByRole('button', { name: 'Edit' }).click();
  await page
    .locator('.modal-card .form-label')
    .filter({ hasText: 'Activity' })
    .locator('input:not([type=checkbox])')
    .first()
    .fill('Focus session block');
  await page.getByRole('button', { name: 'Save activity' }).click();
  await expect(
    page.locator('.setting-row').filter({ hasText: 'Focus session block' }).first(),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Routine', exact: true }).click();
  await expect(page.locator('.summary-ring')).toHaveText('10%');
});

test('weekly reflections and their answers can be reopened', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Goals', exact: true }).click();
  await page.getByRole('button', { name: /Open weekly review/ }).click();
  await page.getByLabel('What went well this week?').fill('A reliable local save flow');
  await page.getByLabel('What did I learn?').fill('A simpler plan works better');
  await page.getByRole('button', { name: 'Save this review' }).click();
  await expect(page.getByText('A reliable local save flow')).toBeVisible();
  await expect(page.getByText('YOUR WEEK, IN REVIEW')).toBeVisible();
  await page.getByRole('button', { name: /A reliable local save flow/ }).click();
  await expect(page.getByLabel('What went well this week?')).toHaveValue('A reliable local save flow');
});

test('one-time tasks appear only on their selected date', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Routine', exact: true }).click();
  await page.getByRole('button', { name: /Add something to today/ }).click();
  await page
    .locator('.modal-card .form-label')
    .filter({ hasText: 'Activity' })
    .locator('input:not([type=checkbox])')
    .first()
    .fill('One-time errand');
  await page.getByRole('button', { name: 'Save activity' }).click();
  await expect(page.getByText('One-time errand')).toBeVisible();
  await page.locator('.day-picker .icon-button').first().click();
  await expect(page.getByText('One-time errand')).toHaveCount(0);
});

test('goal quick-add records movement and Settings explains reminders honestly', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Goals', exact: true }).click();
  const movement = page.locator('.goal-card').filter({ hasText: 'Movement sessions' });
  await movement.locator('.quick-add').click();
  await movement.getByRole('button', { name: 'Save' }).click();
  await expect(movement.locator('.goal-count')).toContainText('1');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(
    page.getByText(/Connect a Supabase account to use push reminders|Sign in to manage reminders/),
  ).toBeVisible();
  await expect(page.getByRole('switch', { name: 'Routine notifications' })).toBeDisabled();
});

test('weekly goal quick-add updates its progress', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Goals', exact: true }).click();
  const focus = page.locator('.goal-card').filter({ hasText: 'Focus sessions' });
  await focus.locator('.quick-add').click();
  await focus.getByRole('button', { name: 'Save' }).click();
  await expect(focus.locator('.goal-count')).toContainText('1');
});

test('backup export contains the versioned local data collections', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: /Export backup/ }).click(),
  ]);
  const stream = await download.createReadStream();
  let body = '';
  for await (const chunk of stream!) body += chunk.toString();
  const backup = JSON.parse(body);
  expect(backup.formatVersion).toBe(1);
  expect(backup.activities.length).toBeGreaterThan(0);
  expect(backup).toHaveProperty('records');
  expect(backup).toHaveProperty('entries');
  expect(backup).toHaveProperty('settings');
  page.on('dialog', async (dialog) => {
    if (dialog.type() === 'prompt') await dialog.accept('MERGE');
    else await dialog.accept();
  });
  const input = page.locator('.file-button input');
  await input.setInputFiles({
    name: 'foresite-backup.json',
    mimeType: 'application/json',
    buffer: Buffer.from(body),
  });
  await expect(page.getByText('Backup merged successfully.')).toBeVisible();
  await input.setInputFiles({
    name: 'malformed.json',
    mimeType: 'application/json',
    buffer: Buffer.from('{"formatVersion":1,"activities":"invalid"}'),
  });
  await expect(page.getByText(/incomplete, malformed or from an unsupported version/)).toBeVisible();
});

test('PWA includes iOS metadata and installable icon assets', async ({ page, request }) => {
  const externalRequests: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).origin !== 'http://127.0.0.1:4174') externalRequests.push(request.url());
  });
  await page.goto('/');
  const response = await request.get('/manifest.webmanifest');
  expect(response.ok()).toBeTruthy();
  const manifest = await response.json();
  expect(manifest.display).toBe('standalone');
  expect(manifest.icons.some((icon: any) => icon.sizes === '192x192')).toBeTruthy();
  expect(manifest.icons.some((icon: any) => icon.sizes === '512x512')).toBeTruthy();
  expect((await request.get('/icon-180.png')).ok()).toBeTruthy();
  expect((await request.get('/apple-splash-1170x2532.png')).ok()).toBeTruthy();
  await expect(page.locator('meta[name="apple-mobile-web-app-capable"]')).toHaveAttribute('content', 'yes');
  await expect(page.locator('meta[name="viewport"]')).toHaveAttribute('content', /viewport-fit=cover/);
  expect(externalRequests).toEqual([]);
});

test('recommendations show their reason and a dismissal survives reload', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('.rec-reason').first()).toBeVisible();
  await page.locator('.dismiss-recommendation').first().click();
  await expect(page.getByText('You’ve dismissed today’s note.')).toBeVisible();
  await page.reload();
  await expect(page.getByText('You’ve dismissed today’s note.')).toBeVisible();
});
