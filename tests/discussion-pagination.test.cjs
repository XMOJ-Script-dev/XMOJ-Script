const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright');

const source = fs.readFileSync(path.join(__dirname, '../XMOJ.user.js'), 'utf8');
const pager = source.match(/^function CreateDiscussionPagination\([\s\S]*?^}/m)[0];
const discussion = source.match(/^( *)if \(UtilityEnabled\("Discussion"\)\) \{\s*Discussion\.classList\.add\("active"\);[\s\S]*?^\1}/m)[0];
// Keep the fixture offline while reproducing Bootstrap's centered, wrapping layout.
const layout = `
    * { box-sizing: border-box }
    .d-flex, .pagination, .input-group { display: flex }
    .flex-wrap { flex-wrap: wrap }
    .justify-content-center { justify-content: center }
    .align-items-center { align-items: center }
    .gap-2 { gap: .5rem }
    .pagination { padding: 0; list-style: none; margin: 0 }
    .page-link, .input-group-text, .btn, .form-control { display: block; padding: .375rem .75rem }
    .input-group-text { display: flex }
    .form-control { flex: 1; min-width: 0 }
    .d-inline-block { display: inline-block }
`;

test('discussion pagination before and after the API responds', async t => {
    const browser = await chromium.launch({executablePath: process.env.XMOJ_CHROMIUM || undefined});
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.route('**/*', route => route.request().isNavigationRequest()
        ? route.fulfill({contentType: 'text/html', body: '<!doctype html><div><div></div></div><a id="Discussion"></a>'})
        : route.abort());

    async function load(route, {user = 'viewer', advance = 0, blockStorage = false} = {}) {
        await page.goto('https://www.xmoj.tech/discuss3/' + route);
        await page.addStyleTag({content: layout});
        await page.evaluate(({user, advance, blockStorage}) => {
            if (advance) {
                const now = Date.now();
                Date.now = () => now + advance;
            }
            if (blockStorage) Object.defineProperty(window, 'localStorage', {
                get() { throw new Error('Storage blocked'); }
            });
            window.SearchParams = new URLSearchParams(location.search);
            window.unsafeWindow = window;
            window.UtilityEnabled = () => true;
            window.IsAdmin = false;
            window.CurrentUsername = user;
            window.Style = document.createElement('style');
            window.escapeHTML = text => text;
            window.GetRelativeTime = window.GetUsernameHTML = window.RenderMathJax = () => {};
            window.RequestAPI = (action, data, callback) => {
                if (action === 'GetPosts' || action === 'GetPost') {
                    window.respond = PageCount => callback({Success: true, Data: {
                        PageCount, Posts: [], Reply: [], Lock: {}, Title: 'Thread', ProblemID: 0
                    }});
                }
            };
        }, {user, advance, blockStorage});
        await page.addScriptTag({content: pager + '\n' + discussion});
    }

    // Replies above the thread pager change height independently of the pager.
    const geometry = () => page.locator('#DiscussionNav').evaluate(nav => {
        const {top, height} = nav.getBoundingClientRect();
        return [height, ...Array.from(nav.querySelectorAll('.page-link, input, button'), element => {
            const rect = element.getBoundingClientRect();
            return [rect.x, rect.y - top, rect.width, rect.height];
        })];
    });
    const labels = () => page.locator('#DiscussPagination .page-link').allTextContents();
    const input = page.locator('#DiscussionNav input');
    const total = page.locator('#DiscussionNav .input-group-text');
    for (const route of ['discuss.php?pid=123&bid=4', 'thread.php?tid=42']) {
        await load(route);
        assert.equal(await total.textContent(), '/ …');
        assert.deepEqual(await labels(), ['«', '1', '2', '»']);
        assert.equal(await page.locator('#DiscussPagination li:first-child.disabled a:not([href])').count(), 1);
        const pending = await geometry();
        assert.equal(await input.isDisabled(), true);
        await page.evaluate(() => respond(10));
        assert.deepEqual(await geometry(), pending);
        assert.deepEqual(await labels(), ['«', '1', '2', '»']);
        assert.equal(await page.locator('#DiscussPagination li:last-child a').getAttribute('href'), page.url() + '&page=10');
        for (const value of ['', '0', '-1', '1.5', '11']) {
            await input.fill(value);
            assert.equal(await input.evaluate(el => el.checkValidity()), false);
        }

        const target = page.url() + '&page=7';
        await input.fill('7');
        if (route.startsWith('thread')) await input.press('Enter');
        else await page.getByRole('button', {name: '跳转'}).click();
        await page.waitForURL(target, {timeout: 3000});

        // Revisit the same list or thread on a different page with the API pending.
        await load(route + '&page=7');
        assert.equal(await total.textContent(), '/ 10');
        assert.equal(await input.getAttribute('max'), '10');
        await input.fill('8');
        const cached = await geometry();
        await page.evaluate(() => respond(9));
        assert.deepEqual(await geometry(), cached);
        assert.equal(await total.textContent(), '/ 9');
        assert.equal(await input.inputValue(), '8');
        assert.equal(await input.getAttribute('max'), '9');
        await load(route);
        assert.equal(await total.textContent(), '/ 9');
    }

    for (const route of ['discuss.php?pid=123&bid=5', 'discuss.php?pid=456&bid=4', 'thread.php?tid=43']) {
        await load(route);
        assert.equal(await total.textContent(), '/ …');
    }
    await load('thread.php?tid=42', {user: 'another'});
    assert.equal(await total.textContent(), '/ …');
    await load('thread.php?tid=42', {advance: 25 * 60 * 60 * 1000});
    assert.equal(await total.textContent(), '/ …');
    await load('thread.php?tid=42', {blockStorage: true});
    assert.equal(await total.textContent(), '/ …');
    await page.evaluate(() => respond(4));
    assert.equal(await total.textContent(), '/ 4');

    await load('discuss.php?pid=123%3Cb%3E&page=9%3Cb%3E');
    assert.equal(await page.locator('h3').textContent(), '讨论列表 - 题目123');
    assert.deepEqual(await labels(), ['«', '1', '2', '»']);
    assert.equal(await page.locator('h3 b, #DiscussionNav b').count(), 0);

    await page.setViewportSize({width: 360, height: 800});
    await load('discuss.php?page=3');
    assert.equal(await page.locator('h3').textContent(), '讨论列表');
    const wrapped = await geometry();
    assert.deepEqual(await labels(), ['«', '2', '3', '4', '»']);
    await page.evaluate(() => respond(8));
    assert.deepEqual(await geometry(), wrapped);
    await input.fill('5');
    await page.evaluate(() => {
        window.dispatchEvent(new Event('focus'));
        return respond(8);
    });
    assert.equal(await input.inputValue(), '5');
    await page.evaluate(() => respond(3));
    assert.deepEqual(await labels(), ['«', '2', '3', '›', '»']);
    assert.deepEqual(await geometry(), wrapped);
    assert.equal(await input.getAttribute('max'), '3');
    await load('discuss.php?page=0');
    const single = await geometry();
    await page.evaluate(() => respond(1));
    assert.deepEqual(await geometry(), single);
    assert.deepEqual(await labels(), ['«', '1', '›', '»']);
    assert.equal(await input.isDisabled(), true);
    assert.equal(await page.locator('#DiscussPagination [href]').count(), 1);
    await page.evaluate(() => respond(0));
    assert.deepEqual(await geometry(), single);
    assert.equal(await total.textContent(), '/ 1');
});
