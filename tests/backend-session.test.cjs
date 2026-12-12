const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../XMOJ.user.js'), 'utf8');
const api = source.slice(source.indexOf('let RequestAPI = ('), source.indexOf('let SyncSettingsToCloud = ('));
const notifications = source.slice(source.indexOf('// WebSocket Notification System'), source.indexOf('function CreateAndShowBBSMentionToast('));
const flush = () => new Promise(resolve => setImmediate(resolve));
const invalid = {Success: false, Data: {TokenInvalid: true}};
const issued = token => ({Success: true, Data: {Token: token}});
const record = (token, username = 'Viewer') => ({Token: token, Username: username});

// All transports are local. Complete requests explicitly to exercise callbacks
// in either order without relying on real timers, network access or credentials.
function Page(storage = {}, settings = {}) {
    const requests = [], sockets = [], logs = [], native = [], failures = [], timers = [];
    let click;
    const log = (...args) => logs.push(args);
    const context = vm.createContext({
        URL, console: {log, error: log}, CurrentUsername: 'Viewer',
        location: new URL('https://fixture.test/index.php'),
        document: {cookie: 'PHPSESSID=sample-session', addEventListener: (name, fn) => { click = fn; }},
        window: {fetch: async url => { native.push(url); return 'response'; }},
        GM_info: {script: {version: 'test'}}, UtilityEnabled: key => settings[key] ?? key === 'RedactLogs',
        GM_getValue: (key, fallback) => storage[key] ?? fallback,
        GM_setValue: (key, value) => { storage[key] = value; },
        GM_xmlhttpRequest(options) {
            const url = new URL(options.url);
            requests.push({
                action: url.pathname.slice(1), auth: JSON.parse(options.data).Authentication,
                reply: data => options.onload({status: 200, responseText: JSON.stringify(data, null, 2)}),
                timeout: options.ontimeout
            });
        },
        WebSocket: class {
            static OPEN = 1;
            static CONNECTING = 0;
            constructor(url) {
                this.url = new URL(url);
                this.readyState = 0;
                sockets.push(this);
            }
            close() { this.readyState = 3; this.onclose({code: 1000}); }
        },
        setTimeout(fn) { timers.push(fn); return timers.length; }, clearTimeout() {},
        failure: error => failures.push(error)
    });
    const run = code => vm.runInContext(code, context);
    run(api + notifications + '\nInterceptNativeLogout(); RetryPendingLogouts();');
    return {
        storage, context, run, requests, sockets, logs, native, failures, timers,
        actions: () => requests.map(request => request.action),
        request: () => run('RequestAPI("GetUserInfo", {}, null, failure)'),
        connect: () => run('ConnectNotificationSocket()'),
        classicLogout() {
            let prevented = false;
            click({target: {closest: () => new URL('https://fixture.test/logout.php')},
                preventDefault() { prevented = true; }, stopImmediatePropagation() {}});
            assert.equal(prevented, true);
        }
    };
}

for (const ui of ['classic', 'web']) {
    test(ui + ' logout waits for pending login and revokes its token before navigation', async () => {
        const page = Page();
        const connecting = page.connect();
        page.request();
        assert.deepEqual(page.actions(), ['Login']);
        const logout = ui === 'web' ? page.context.window.fetch('/api/logout', {method: 'POST'}) : page.classicLogout();
        page.requests[0].reply(issued('late'));
        await flush();
        assert.deepEqual(page.actions(), ['Login', 'Logout']);
        assert.deepEqual(page.requests[1].auth, {Token: 'late'});
        assert.equal(page.native.length, 0);
        assert.equal(page.context.location.pathname, '/index.php');
        page.requests[1].reply({Success: true});
        await Promise.all([connecting, logout, flush()]);
        if (ui === 'web') assert.deepEqual(page.native, ['/api/logout']);
        else assert.equal(page.context.location.pathname, '/logout.php');
        await page.connect();
        assert.equal(page.sockets.length, 0);
        assert.equal(page.timers.length, 0);
        assert.equal(page.failures.length, 1);
        assert.ok(!page.storage.BackendToken);
        assert.deepEqual(page.actions(), ['Login', 'Logout']);
    });
}

test('parallel notifications and API calls share one login, and socket messages never replace it', async () => {
    const page = Page({}, {DebugMode: true});
    const connecting = [page.connect(), page.connect()];
    page.request();
    assert.deepEqual(page.actions(), ['Login']);
    page.requests[0].reply(issued('sample-token'));
    await Promise.all(connecting);
    assert.equal(page.sockets.length, 1);
    const socket = page.sockets[0];
    assert.equal(socket.url.searchParams.has('IssueToken'), false);
    assert.equal(socket.url.searchParams.has('SessionID'), false);
    socket.onmessage({data: JSON.stringify({type: 'connected', token: 'unused-token'})});
    socket.onerror({target: socket});
    assert.equal(page.storage.BackendToken.Token, 'sample-token');
    assert.deepEqual(page.requests[1].auth, {Token: 'sample-token'});
    assert.doesNotMatch(JSON.stringify(page.logs), /sample-token|unused-token|sample-session/);
    const logout = page.context.window.fetch('/api/logout', {method: 'POST'});
    page.requests[2].reply({Success: true});
    await logout;
    assert.equal(socket.readyState, 3);
    assert.equal(page.timers.length, 0);
});

test('an older backend still supports session authentication and notifications', async () => {
    const page = Page();
    const connecting = page.connect();
    page.request();
    page.requests[0].reply({Success: false, Message: '访问的页面不存在'});
    await connecting;
    assert.equal(page.sockets[0].url.searchParams.get('SessionID'), 'sample-session');
    assert.equal(page.requests[1].auth.SessionID, 'sample-session');
    assert.deepEqual(page.actions(), ['Login', 'GetUserInfo']);
});

for (const failure of ['timeout', 'rejection']) {
    test('logout ' + failure + ' queues revocation without reusing the credential', async () => {
        const page = Page({BackendToken: record('old')});
        const logout = page.context.window.fetch('/api/logout', {method: 'POST'});
        if (failure === 'timeout') page.requests[0].timeout();
        else page.requests[0].reply({Success: false});
        assert.equal(await logout, 'response');
        assert.equal(page.storage.BackendToken, null);
        const next = Page(page.storage);
        next.request();
        assert.deepEqual(next.actions(), ['Logout', 'Login']);
        assert.deepEqual(next.requests[0].auth, {Token: 'old'});
        next.requests[0].reply(invalid);
        await flush();
        assert.equal(next.storage.BackendTokenPendingLogout.length, 0);
    });
}

test('account changes retire the previous credential and preserve the new account', async () => {
    const page = Page({BackendToken: record('old', 'Another')});
    page.request();
    page.requests[0].reply(issued('new'));
    await flush();
    assert.deepEqual(page.actions(), ['Login', 'Logout', 'GetUserInfo']);
    assert.deepEqual(page.requests[1].auth, {Token: 'old'});
    page.requests[1].reply({Success: true});
    assert.equal(page.storage.BackendToken.Token, 'new');
    assert.equal(page.storage.BackendToken.Username, 'Viewer');
});

test('a late response from another account cannot overwrite the current session', async () => {
    const page = Page();
    page.request();
    page.storage.BackendToken = record('other-tab', 'Another');
    page.requests[0].reply(issued('discard'));
    assert.deepEqual(page.requests[1].auth, {Token: 'discard'});
    page.requests[1].reply({Success: true});
    await flush();
    assert.equal(page.failures.length, 1);
    assert.equal(page.storage.BackendToken.Token, 'other-tab');
    assert.deepEqual(page.actions(), ['Login', 'Logout']);
});

test('parallel stale invalidations share the refresh and leave the replacement intact', async () => {
    const page = Page({BackendToken: record('old')});
    page.request();
    page.request();
    page.requests[0].reply(invalid);
    page.requests[2].reply(issued('new'));
    await flush();
    page.requests[1].reply(invalid);
    await flush();
    assert.deepEqual(page.actions(), ['GetUserInfo', 'GetUserInfo', 'Login', 'GetUserInfo', 'GetUserInfo']);
    assert.equal(page.storage.BackendToken.Token, 'new');
    assert.equal(page.requests[4].auth.Token, 'new');
});

test('a delayed LogoutAll response cannot clear a replacement token', () => {
    const page = Page({BackendToken: record('old')});
    page.run('RevokeAllBackendTokens(() => {})');
    page.storage.BackendToken = record('new');
    page.requests[0].reply({Success: true});
    assert.equal(page.storage.BackendToken.Token, 'new');
});

test('a fresh stored session clears the login failure cooldown', () => {
    const page = Page();
    page.request();
    page.requests[0].timeout();
    return flush().then(() => {
        page.storage.BackendToken = record('new');
        page.request();
        page.requests[1].reply(invalid);
        assert.deepEqual(page.actions(), ['Login', 'GetUserInfo', 'Login']);
    });
});

test('local debug mode cannot consume production credentials or pending revocations', () => {
    const page = Page({BackendToken: record('prod'), BackendTokenPendingLogout: [{token: 'queued', expires: Date.now() + 60000}]}, {SuperDebug: true});
    page.request();
    assert.deepEqual(page.actions(), ['Login']);
    assert.equal(page.requests[0].auth.Token, undefined);
});

test('only native same-origin logout revokes a token before username initialization', async () => {
    const page = Page({BackendToken: record('old')});
    page.context.CurrentUsername = undefined;
    await page.context.window.fetch('https://other.test/api/logout', {method: 'POST'});
    assert.equal(page.requests.length, 0);
    const logout = page.context.window.fetch('/api/logout', {method: 'POST'});
    assert.deepEqual(page.actions(), ['Logout']);
    page.requests[0].reply({Success: true});
    await logout;
    assert.equal(page.storage.BackendToken, null);
});

test('logout in another tab invalidates an outstanding exchange', async () => {
    const storage = {};
    const first = Page(storage);
    const second = Page(storage);
    first.request();
    await second.context.window.fetch('/api/logout', {method: 'POST'});
    first.requests[0].reply(issued('delayed'));
    assert.deepEqual(first.actions(), ['Login', 'Logout']);
    first.requests[1].reply({Success: true});
    await flush();
    assert.ok(!storage.BackendToken);
    assert.equal(first.failures.length, 1);
});

test('expired revocations are forgotten without contacting the backend', () => {
    const page = Page({BackendTokenPendingLogout: [{token: 'expired', expires: 1}]});
    assert.equal(page.requests.length, 0);
    assert.equal(page.storage.BackendTokenPendingLogout.length, 0);
});
