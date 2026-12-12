const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../XMOJ.user.js'), 'utf8');
const loader = source.slice(source.indexOf('const MonacoCDNs ='), source.indexOf('const AdminUserList')) +
    source.slice(source.indexOf('let MonacoLoadPromise ='), source.indexOf('async function createMonacoEditor('));
const primary = 'https://cdnjs.cloudflare.com/ajax/libs/monaco-editor/0.52.2/min/vs';
const fallback = 'https://unpkg.com/monaco-editor@0.52.2/min/vs';

function Page(failed) {
    const loads = [], paths = [];
    const page = vm.createContext({setTimeout, clearTimeout});
    page.document = {
        createElement: () => ({remove() {}}),
        head: {appendChild(script) {
            loads.push(script.src);
            queueMicrotask(() => {
                if (failed.has(script.src)) return script.onerror();
                page.require = (modules, done) => {
                    assert.deepEqual([...modules], ['vs/editor/editor.main']);
                    page.monaco = {};
                    done();
                };
                page.require.config = config => paths.push([...config.paths.vs]);
                script.onload();
            });
        }}
    };
    vm.runInContext(loader, page);
    return {loads, paths, ensure: page.ensureMonaco};
}

test('Monaco shares the primary loader and configures both module paths', async () => {
    const page = Page(new Set());
    await Promise.all([page.ensure(), page.ensure()]);
    assert.deepEqual(page.loads, [primary + '/loader.js']);
    assert.deepEqual(page.paths, [[primary, fallback]]);
});

test('Monaco skips a failed CDN for the loader and every module', async () => {
    const page = Page(new Set([primary + '/loader.js']));
    await Promise.all([page.ensure(), page.ensure()]);
    assert.deepEqual(page.loads, [primary + '/loader.js', fallback + '/loader.js']);
    assert.deepEqual(page.paths, [[fallback]]);
});

test('Monaco can retry after both loader requests fail', async () => {
    const failed = new Set([primary + '/loader.js', fallback + '/loader.js']);
    const page = Page(failed);
    await assert.rejects(page.ensure(), /loader unavailable/);
    failed.clear();
    await page.ensure();
    assert.equal(page.loads.length, 3);
    assert.deepEqual(page.paths, [[primary, fallback]]);
});
