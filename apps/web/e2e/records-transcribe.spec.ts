import { expect, test, type Locator, type Page } from '@playwright/test';
import { expectNoAxeViolations, goTo } from './support';

/**
 * Typing in a paper visit's diagnosis from its OPD sheet (#1308) with the keyboard alone, at
 * every width. A full page load resets the mock, so everything after it happens inside the app.
 */

/** Focus, then Enter, as a person reaching a control with the keyboard would. */
async function press(page: Page, control: Locator) {
  await control.focus();
  await expect(control).toBeFocused();
  await page.keyboard.press('Enter');
}

test('records: type in a diagnosis from the keyboard and keep the place', async ({ page }) => {
  await page.goto('/');
  await goTo(page, 'Medical records');
  await page.getByRole('link', { name: 'Coding queue' }).click();
  await page.getByLabel('Show', { exact: true }).selectOption({ label: 'OPD sheets to type in' });
  await press(page, page.getByRole('button', { name: /^Type in diagnosis/ }));

  const dialog = page.getByRole('dialog');
  await expectNoAxeViolations(page);
  const first = dialog.getByRole('textbox', { name: /Diagnosis 1 as written/ });
  await first.focus();
  await page.keyboard.type('Acute gastritis');
  await press(page, dialog.getByRole('button', { name: 'Add another diagnosis' }));
  await press(page, dialog.getByRole('button', { name: 'Remove diagnosis 2' }));
  await expect(dialog.getByRole('button', { name: 'Add another diagnosis' })).toBeFocused();
  await press(page, dialog.getByRole('button', { name: 'Save diagnosis' }));

  await expect(page.getByText('No OPD sheet is waiting to be typed in.')).toBeVisible();
  await expect(
    page.getByRole('status').filter({ hasText: 'It is waiting for a code.' }),
  ).toBeVisible();
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(false);
});
