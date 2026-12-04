import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { build } from 'vite';
import { describe, expect, it } from 'vitest';

const fixture = (file: string) => fileURLToPath(new URL(`./__browser__/${file}`, import.meta.url));

describe.skipIf(!process.env.CI && process.env.GATEKEEPER_BROWSER_QA !== '1')('portal sidebar', () => {
  it('keeps account controls and the last navigation link reachable on a short desktop viewport', async () => {
    const runtime = fixture('sidebar-runtime.tsx');
    const result = await build({
      configFile: false,
      logLevel: 'silent',
      mode: 'production',
      define: { 'process.env.NODE_ENV': JSON.stringify('production') },
      oxc: { jsx: { runtime: 'automatic', development: false } },
      resolve: { alias: Object.fromEntries(
        ['next/navigation', 'next/link', '@convex-dev/auth/react', 'convex/react'].map(name => [name, runtime]),
      ) },
      build: { write: false, lib: { entry: fixture('sidebar-fixture.tsx'), formats: ['iife'], name: 'SidebarFixture' } },
    });
    const chunks = (Array.isArray(result) ? result : [result]).flatMap(part => 'output' in part ? part.output : []);
    const bundle = chunks.map(chunk => 'code' in chunk ? chunk.code : '').join('\n');
    const css = chunks.filter(chunk => chunk.fileName.endsWith('.css')).map(chunk => 'source' in chunk ? String(chunk.source) : '').join('\n');

    const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      const pageErrors: string[] = [];
      page.on('pageerror', error => pageErrors.push(error.message));
      await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
      await page.route('https://fixture.test/**', route => {
        if (route.request().url().endsWith('/api/shift-exceptions')) {
          return route.fulfill({ json: { summary: { open: 0 } } });
        }
        if (route.request().url().endsWith('/fixture.css')) {
          return route.fulfill({ contentType: 'text/css', body: css });
        }
        if (route.request().url().endsWith('/fixture.js')) {
          return route.fulfill({ contentType: 'text/javascript', body: bundle });
        }
        return route.fulfill({
          contentType: 'text/html; charset=utf-8',
          body: '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/fixture.css"></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>',
        });
      });
      await page.goto('https://fixture.test/missing');

      const output = process.env.GATEKEEPER_SIDEBAR_PROOF_DIR;
      const phase = process.env.GATEKEEPER_SIDEBAR_PROOF_PHASE || 'after';
      const sidebar = page.locator('aside');
      const signOut = sidebar.getByRole('button', { name: 'Sign Out' });
      expect(pageErrors).toEqual([]);
      await signOut.waitFor({ timeout: 5_000 });
      if (output) {
        await page.screenshot({ path: join(output, `desktop-${phase}.png`) });
        await page.setViewportSize({ width: 390, height: 844 });
        await page.getByRole('button', { name: 'Menu', exact: true }).click();
        await page.getByRole('link', { name: 'Guide Center' }).waitFor();
        await page.screenshot({ path: join(output, `phone-${phase}.png`) });
        await page.getByRole('button', { name: 'Close menu' }).click({ position: { x: 5, y: 100 } });
      }

      await page.setViewportSize({ width: 1280, height: 600 });
      if (output) await page.screenshot({ path: join(output, `desktop-short-${phase}.png`) });
      const signOutBox = await signOut.boundingBox();
      expect(signOutBox).not.toBeNull();
      expect(signOutBox!.y + signOutBox!.height).toBeLessThanOrEqual(600);

      const navigation = sidebar.getByRole('navigation');
      const guideLink = navigation.getByRole('link', { name: 'Guide Center' });
      await guideLink.scrollIntoViewIfNeeded();
      expect(await navigation.evaluate(nav => nav.scrollTop)).toBeGreaterThan(0);
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
      await signOut.click({ trial: true });
      await guideLink.click({ trial: true });

      await page.setViewportSize({ width: 390, height: 844 });
      await expect.poll(() => sidebar.isVisible()).toBe(false);
      await page.getByRole('button', { name: 'Menu', exact: true }).click();
      await expect.poll(() => page.getByRole('link', { name: 'Guide Center' }).isVisible()).toBe(true);
    } finally {
      await browser.close();
    }
  }, 60_000);
});
