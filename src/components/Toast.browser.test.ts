import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright-core';
import { build } from 'vite';

let browser: Browser | undefined;
let bundle = '';
let css = '';

beforeAll(async () => {
  try {
    browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  } catch (error) {
    if (process.env.CI || process.env.GATEKEEPER_TOAST_PROOF_DIR) throw error;
    return;
  }
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    mode: 'production',
    oxc: { jsx: { runtime: 'automatic', development: false } },
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    build: {
      write: false,
      lib: {
        entry: fileURLToPath(new URL('./__browser__/toast-fixture.tsx', import.meta.url)),
        formats: ['iife'], name: 'ToastFixture',
      },
    },
  });
  for (const output of (Array.isArray(result) ? result : [result])) {
    if (!('output' in output)) continue;
    for (const chunk of output.output) {
      if ('code' in chunk) bundle += chunk.code;
      else if (chunk.fileName.endsWith('.css')) css += String(chunk.source);
    }
  }
}, 30_000);

afterAll(async () => { await browser?.close(); });

it.for([
  { name: 'phone', width: 390, height: 844 },
  { name: 'desktop', width: 1280, height: 800 },
])('keeps a registration confirmation readable on $name', async ({ name, width, height }, context) => {
  if (!browser) context.skip();
  const page = await browser!.newPage({ viewport: { width, height }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(3_000);
  try {
    await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
    await page.setContent('<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div></body></html>');
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: bundle });
    await page.getByRole('button', { name: 'Show sample confirmation' }).click();
    const message = page.getByText(/^Kiosk "SyntheticKiosk.*" registered$/);
    await message.waitFor();
    const rects = await message.evaluate(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return [...range.getClientRects()].map(rect => ({ left: rect.left, right: rect.right }));
    });
    const proofDir = process.env.GATEKEEPER_TOAST_PROOF_DIR;
    if (proofDir) await page.screenshot({ path: `${proofDir}/${name}-${process.env.GATEKEEPER_TOAST_PROOF_STATE ?? 'after'}.png`, animations: 'disabled' });
    expect(rects.length).toBeGreaterThan(1);
    const toast = await message.locator('..').boundingBox();
    expect(toast).not.toBeNull();
    expect(toast!.x).toBeGreaterThanOrEqual(0);
    expect(toast!.x + toast!.width).toBeLessThanOrEqual(width);
    expect(rects.every(rect => rect.left >= toast!.x && rect.right <= toast!.x + toast!.width)).toBe(true);
  } finally {
    await page.close();
  }
});
