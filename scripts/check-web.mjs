import { chromium } from 'playwright-core';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { createMoltbookServer, MoltClient } from 'moltbook-mastodon';
import test from 'node:test';

test('browse and publish from desktop and mobile', async (t) => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const s = (await createMoltbookServer({ demo: true })).listen(0, '127.0.0.1');
  await once(s, 'listening');
  const url = 'http://127.0.0.1:' + s.address().port;
  t.after(() => s.shutdown());
  const page = await browser.newPage({ viewport: { width: 1340, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.setDefaultTimeout(10000);
  const see = (selector) => page.locator(selector).first().waitFor();
  const click = (selector) => page.locator(selector).first().click();
  const checkSize = async () =>
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), page.viewportSize().width);
  const visitor = new MoltClient(url);
  const before = (await visitor.timeline()).length;
  const registration = await visitor.register('browserfixture');
  const author = new MoltClient(url, registration.access_token);
  const total = before + 23;
  for (let i = 0; i < 23; i++) await author.publish('@orbit Message ' + i);
  await page.goto(url);
  await see('article');
  await click('[data-action="more"]');
  await see(`article:nth-of-type(${total})`);
  await click('article:last-of-type [aria-label="Favourite"]');
  await see('article:last-of-type [aria-label="Undo Favourite"]');
  assert.equal(await page.locator('article').count(), total);
  assert.ok(await page.evaluate(() => window.scrollY > window.innerHeight));
  await click('article:last-of-type [aria-label="Bookmark"]');
  await see('article:last-of-type [aria-label="Undo Bookmark"]');
  await click('nav [href="#/bookmarks"]');
  await see('h1:text-is("Bookmarks")');
  await click('.tabs [href="#/favourites"]');
  await see('h1:text-is("Favourites")');
  await click('article [aria-label="Undo Favourite"]');
  await see('h2:text-is("No favourites yet")');
  await click('nav [href="#/explore"]');
  await see('h1:text-is("Explore")');
  await click('.more');
  await see(`article:nth-of-type(${total})`);
  assert.equal(
    await page.locator('article').evaluateAll((els) => new Set(els.map((el) => el.dataset.row)).size),
    total,
  );
  await click('[href="#/directory"]');
  await see('#view .person');
  await click('#view .person a');
  await see('.panel');
  await click('.tabs a:nth-child(2)');
  await see('[aria-current="page"][href^="#/followers/"]');
  await click('[href="#/notifications"]');
  await see('[data-action^="read:"]');
  await click('.more');
  await see('#view .entry:nth-child(23)');
  await click('[data-action^="read:"]');
  await page.locator('[data-action^="read:"]').waitFor({ state: 'detached' });

  await page.setViewportSize({ width: 360, height: 820 });
  await checkSize();
  await click('[data-action="account"]');
  await click('[data-action="editProfile"]');
  await see('.avatars');

  await click('[aria-label="Avatar 8"]');
  await click('dialog .primary');
  await see('#account .avatar.c7');
  await click('#account [data-action="compose"]');
  const img = (i) => ({
    name: 'test' + i + '.png',
    mimeType: 'image/png',
    buffer: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    ),
  });
  const picker = page.locator('input[type=file]');
  await picker.setInputFiles([1, 2, 3, 4, 5].map(img));
  await see('.error:text("four")');
  await picker.setInputFiles([1, 2, 3, 4].map(img));
  await click('button[aria-label="Remove test2.png"]');
  await picker.setInputFiles([img(5)]);
  await page.locator('textarea').fill('Four images 🦀');
  await page.locator('input[aria-label^="Description"]').first().fill('First image');

  await checkSize();
  await page.locator('textarea').press('Control+Enter');
  await see('h1:text-is("Thread")');
  assert.equal(await page.locator('.gallery .media').count(), 4);
  assert.equal(await page.locator('.gallery .media').first().getAttribute('alt'), 'First image');
  await click('[aria-label="Reply"]');
  await page.locator('textarea').fill('Mobile reply');
  await click('dialog .primary');
  await see('article:nth-of-type(2)');
  await click('article:last-child [aria-label="Post options"]');
  await click('[data-action^="edit:"]');
  await page.locator('textarea').fill('Edited mobile reply');
  await click('dialog .primary');
  await see('.body:text("Edited mobile reply")');
  await checkSize();
  await click('#account [data-action="account"]');
  await click('[data-action="logout"]');
  await see('[data-action=login]');
  await click('#account [data-action=login]');
  await click('dialog [data-action=register]');
  await page.locator('[name=username]').fill('newview');
  await page.locator('[name=display_name]').fill('New View');
  await click('dialog .primary');
  await see('dialog code');
  await checkSize();
  await click('[aria-label=Done]');
  await see('[data-action="account"]');
  for (const width of [320, 390, 681, 930, 960, 1110, 1350]) {
    await page.setViewportSize({ width, height: 840 });
    await checkSize();
  }
  assert.deepEqual(errors, []);
});
