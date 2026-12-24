import { expect, type Page, test } from '@playwright/test';
import { ssoToken } from '../tests/helpers/nexora.ts';
import { a11y, STANDALONE as BASE, watch } from './helpers';

/** Sign in the way NEXORA's account app sends someone back: with the state this browser was given. */
async function signInWithNexora(page: Page, sub: string) {
  const start = await page.request.get(`${BASE}/v1/auth/nexora`, { maxRedirects: 0 });
  const state = new URL(start.headers().location!).searchParams.get('state')!;
  const token = ssoToken({ state, sub, org: `org_${sub}`, email: `${sub}@example.com` });
  await page.goto(`${BASE}/v1/auth/nexora?token=${encodeURIComponent(token)}&state=${encodeURIComponent(state)}`);
}

const heading = (page: Page) => page.getByRole('heading', { name: 'Accept the terms to continue' });

test('terms: someone new from NEXORA accepts them by keyboard, once, and lands where they were going', async ({
  page,
}) => {
  const w = watch(page);
  await signInWithNexora(page, 'terms_keyboard');
  await expect(heading(page)).toBeFocused();
  await expect(page.getByRole('link', { name: 'Terms of Service' })).toHaveAttribute('href', /^https:.*terms/);
  await expect(page.getByRole('link', { name: 'Privacy Policy' })).toHaveAttribute('href', /^https:.*privacy/);
  await expect(page.getByRole('navigation')).toHaveCount(0);

  // another address is no way round it
  await page.goto(`${BASE}/#/workflows`);
  await page.reload();
  await expect(heading(page)).toBeFocused();

  const box = page.getByRole('checkbox');
  await expect(box).not.toBeChecked();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Terms of Service' })).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(box).toBeFocused();
  await page.keyboard.press('Enter'); // not ticked: the form is not sent
  await expect(heading(page)).toBeVisible();
  await page.keyboard.press('Space');
  await expect(box).toBeChecked();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Accept' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Workflows' }).first()).toBeVisible();

  await page.reload();
  await expect(page.getByRole('heading', { name: 'Workflows' }).first()).toBeVisible();
  await expect(heading(page)).toHaveCount(0);
  w.assertClean();
});

test('terms: the screen is accessible in dark and light, on a desktop and a phone, and offers a way out', async ({
  page,
}) => {
  const w = watch(page);
  await signInWithNexora(page, 'terms_screen');
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 800 });
    for (const colorScheme of ['dark', 'light'] as const) {
      await page.emulateMedia({ colorScheme });
      await expect(heading(page)).toBeVisible();
      await a11y(page, `terms ${width}px (${colorScheme})`);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
    }
  }
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
  w.assertClean();
});
