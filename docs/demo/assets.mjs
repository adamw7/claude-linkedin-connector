// Draws the files the demo posts (assets/), from assets.html. Needs Playwright with Chromium.
import { createRequire } from 'node:module';
import { join } from 'node:path';

const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 627 } });
const show = async (name) => {
  await page.goto('about:blank');
  await page.goto(`file://${join(import.meta.dirname, 'assets.html')}#${name}`);
  await page.evaluate(() => document.fonts.ready);
};
const out = (file) => join(import.meta.dirname, 'assets', file);
for (const name of ['launch', 'cover']) {
  await show(name);
  await page.screenshot({ path: out(`${name}.png`) });
}
await show('handbook');
await page.pdf({ path: out('handbook.pdf'), preferCSSPageSize: true, printBackground: true });
for (const index of [0, 1, 2]) await page.locator('.page').nth(index).screenshot({ path: out(`handbook-${index + 1}.png`) });
await browser.close();
