// Run with: node tests/product-regressions.test.js (no database connection).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const root = path.join(__dirname, '..');
const plain = value => JSON.parse(JSON.stringify(value));
const cloudStorageStub = {
    productCloudinaryStorage: { _handleFile() {}, _removeFile() {} },
    bannerCloudinaryStorage: { _handleFile() {}, _removeFile() {} },
    avatarCloudinaryStorage: { _handleFile() {}, _removeFile() {} },
    async destroyCloudinaryUrls() {},
    async destroyUploadedFiles() {},
    async destroyUploadedProductFiles() {}
};

test('startup errors retain aggregate connection causes without logging credentials', () => {
    const { errorFields } = require('../src/config/logger');
    const causes = ['::1', '127.0.0.1'].map(address => Object.assign(new Error(`connect ECONNREFUSED ${address}:3306`), { code: 'ECONNREFUSED', address, port: 3306 }));
    const failure = Object.assign(new AggregateError(causes, ''), { code: 'ECONNREFUSED', password: 'never-log-this' });
    const fields = errorFields(failure);
    assert.match(fields.error, /127\.0\.0\.1:3306/);
    assert.equal(fields.code, 'ECONNREFUSED');
    assert.equal(fields.causes.length, 2);
    assert.equal(fields.causes[0].address, '::1');
    assert.doesNotMatch(JSON.stringify(fields), /never-log-this|password/);
    assert.equal(errorFields(new Error('Migration checksum mismatch')).error, 'Migration checksum mismatch');
});

async function startupFixture(failure, listenFailure) {
    const { EventEmitter } = require('node:events');
    const events = [];
    const logs = [];
    const server = new EventEmitter();
    server.listen = (port, callback) => {
        events.push('listen');
        queueMicrotask(() => listenFailure ? server.emit('error', listenFailure) : callback());
    };
    const processStub = { env: { DB_HOST: 'localhost', DB_PORT: '3306' }, once() {}, exitCode: 0 };
    const modules = {
        dotenv: { config() {} },
        http: { createServer() { return server; } },
        'socket.io': { Server: class {} },
        './src/app': { createApp() { return { app: { set() {} }, sessionMiddleware() {} }; } },
        './src/config/database': { async end() { events.push('pool-end'); } },
        './src/config/mail': { async testConnection() { events.push('email-check'); } },
        './src/config/runtime': { port: 3000 },
        './src/realtime/chat-socket': () => {},
        './src/config/logger': {
            errorFields: require('../src/config/logger').errorFields,
            info(message) { logs.push({ message }); }, error(message, fields) { logs.push({ message, ...fields }); }
        },
        './src/services/data-consistency': { async repairBusinessData() { events.push('repair'); } },
        './src/services/job-queue': { configure() { events.push('queue-configure'); }, start() { events.push('queue-start'); }, async stop() { events.push('queue-stop'); } },
        './src/config/migrate': { async migrate() { events.push('migrate'); if (failure) throw failure; } }
    };
    const context = vm.createContext({ module: { exports: {} }, process: processStub, queueMicrotask, require(name) {
        if (!Object.hasOwn(modules, name)) throw new Error('Unexpected import: ' + name);
        return modules[name];
    } });
    vm.runInContext(fs.readFileSync(path.join(root, 'server.js'), 'utf8'), context);
    await context.module.exports.runningServer.ready;
    return { events, logs, process: processStub };
}

test('startup reports unavailable MySQL and port conflicts, and starts jobs only after HTTP is listening', async () => {
    const failure = Object.assign(new AggregateError([Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:3306'), { code: 'ECONNREFUSED' })], ''), { code: 'ECONNREFUSED' });
    const failed = await startupFixture(failure);
    assert.deepEqual(failed.events, ['migrate', 'queue-stop', 'pool-end']);
    assert.equal(failed.process.exitCode, 1);
    assert.equal(failed.logs[0].phase, 'database_migration');
    assert.match(failed.logs[0].error, /ECONNREFUSED/);
    assert.equal(failed.logs[0].database_port, 3306);
    const busy = await startupFixture(null, Object.assign(new Error('address already in use'), { code: 'EADDRINUSE' }));
    assert.ok(!busy.events.includes('queue-start'));
    assert.ok(busy.logs.some(log => log.message === 'server_start_failed' && log.phase === 'http_listener'));
    const started = await startupFixture();
    assert.deepEqual(started.events, ['migrate', 'repair', 'queue-configure', 'listen', 'queue-start', 'email-check']);
    assert.ok(started.logs.some(log => log.message === 'server_started'));
});

function contactsInboxFixture(fetchHandler) {
    const elements = new Map();
    const handlers = new Map();
    const sockets = new Map();
    function element() {
        let html = '';
        const classes = new Set();
        return {
            value: '', textContent: '', hidden: false, disabled: false, style: {}, children: [], scrollHeight: 100,
            classList: { add(name) { classes.add(name); }, remove(name) { classes.delete(name); }, contains(name) { return classes.has(name); }, toggle(name, force) { if (force) classes.add(name); else classes.delete(name); } },
            get innerHTML() { return html; }, set innerHTML(value) { html = value; this.children = []; },
            appendChild(child) { this.children.push(child); }, setAttribute() {},
            addEventListener(name, callback) { handlers.set(name, callback); },
            querySelector(selector) { return selector === '.inbox-list-state' && html.includes('inbox-list-state') ? { remove() { html = ''; } } : null; }
        };
    }
    const document = {
        hidden: false, body: element(), addEventListener() {}, createElement: element,
        getElementById(id) { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); },
        querySelector(selector) { return selector === '.custom-toast' ? null : this.getElementById(selector); }
    };
    const context = vm.createContext({ document, window: { addEventListener() {}, adminConfirm: async () => true },
        fetch: async (url, options) => ({ ok: true, async json() { return fetchHandler ? fetchHandler(url, options) : { conversations: [] }; } }),
        setInterval() {}, setTimeout() {}, clearTimeout() {},
        io() { return { on(name, callback) { sockets.set(name, callback); }, emit() {} }; }
    });
    const source = fs.readFileSync(path.join(root, 'public/js/admin-contacts.js'), 'utf8');
    vm.runInContext(source.replace(/\}\)\(\);\s*$/, `globalThis.inbox = {
        renderConversationList, openConversation, sendMessage, appendMessage, initSocket,
        setItems(items) { conversations = items; }, setFilter(filter) { currentFilter = filter; }
    }; })();`), context);
    return { inbox: context.inbox, el: id => document.getElementById(id), sockets };
}

test('admin inbox combines unread/status filters and accent-insensitive search and escapes customer content', () => {
    const fixture = contactsInboxFixture();
    fixture.inbox.setItems([
        { id: 1, user_name: 'Nguyễn Ánh', user_email: 'anh@example.com', status: 'open', unread_count: 2, last_message: '<img src=x onerror=alert(1)>' },
        { id: 2, user_name: 'Bình', status: 'closed', unread_count: 0 }
    ]);
    fixture.el('searchInput').value = 'nguyen';
    fixture.inbox.renderConversationList();
    assert.match(fixture.el('chatList').innerHTML, /Nguyễn Ánh/);
    assert.doesNotMatch(fixture.el('chatList').innerHTML, /Bình|<img/);
    assert.match(fixture.el('chatList').innerHTML, /&lt;img/);
    assert.equal(fixture.el('inboxUnread').textContent, 2);
    fixture.el('searchInput').value = '';
    fixture.inbox.setFilter('closed');
    fixture.inbox.renderConversationList();
    assert.match(fixture.el('chatList').innerHTML, /Bình/);
    assert.doesNotMatch(fixture.el('chatList').innerHTML, /Nguyễn Ánh/);
    fixture.inbox.setFilter('unread');
    fixture.inbox.renderConversationList();
    assert.match(fixture.el('chatList').innerHTML, /Nguyễn Ánh/);
    assert.doesNotMatch(fixture.el('chatList').innerHTML, /Bình/);
});

test('admin inbox ignores late conversation responses and disables sending to a closed conversation', async () => {
    let resolveFirst;
    const first = new Promise(resolve => { resolveFirst = resolve; });
    const fixture = contactsInboxFixture(url => url.endsWith('/1') ? first : { conversation: { id: 2, user_name: 'Khách thứ hai', status: 'closed' }, messages: [] });
    const openingFirst = fixture.inbox.openConversation(1);
    await fixture.inbox.openConversation(2);
    resolveFirst({ conversation: { id: 1, user_name: 'Khách thứ nhất', status: 'open' }, messages: [] });
    await openingFirst;
    assert.equal(fixture.el('chatHeaderName').textContent, 'Khách thứ hai');
    assert.equal(fixture.el('messageInput').disabled, true);
    assert.equal(fixture.el('sendBtn').disabled, true);
});

test('admin inbox preserves per-customer drafts and cannot append a sent reply to a different conversation', async () => {
    let resolveSend;
    let sends = 0;
    const fixture = contactsInboxFixture((url, options) => {
        if (options?.method === 'POST') { sends++; return new Promise(resolve => { resolveSend = resolve; }); }
        if (url.endsWith('/conversations')) return { conversations: [] };
        return { conversation: { id: Number(url.split('/').pop()), status: 'open', user_name: 'Khách hàng' }, messages: [] };
    });
    await fixture.inbox.openConversation(1);
    fixture.el('messageInput').value = 'Xin chào khách thứ nhất';
    const sending = fixture.inbox.sendMessage();
    await fixture.inbox.sendMessage();
    assert.equal(sends, 1);
    await fixture.inbox.openConversation(2);
    fixture.el('messageInput').value = 'Bản nháp cho khách thứ hai';
    resolveSend({ success: true, message: { id: 100, sender_type: 'admin', content: 'Xin chào khách thứ nhất' } });
    await sending;
    assert.equal(fixture.el('chatMessages').children.length, 0);
    assert.equal(fixture.el('messageInput').value, 'Bản nháp cho khách thứ hai');
    await fixture.inbox.openConversation(1);
    await fixture.inbox.openConversation(2);
    assert.equal(fixture.el('messageInput').value, 'Bản nháp cho khách thứ hai');
    fixture.inbox.appendMessage({ id: 101, sender_type: 'user', content: 'Test' });
    fixture.inbox.appendMessage({ id: 101, sender_type: 'user', content: 'Test' });
    assert.equal(fixture.el('chatMessages').children.length, 1);
    fixture.inbox.initSocket();
    assert.ok(fixture.sockets.has('typing'));
    fixture.sockets.get('typing')({ conversation_id: 1, sender: 'user' });
    assert.equal(fixture.el('typingIndicator').textContent, '');
    fixture.sockets.get('typing')({ conversation_id: 2, sender: 'user' });
    assert.match(fixture.el('typingIndicator').textContent, /đang nhập/);
});

test('database schema includes ownership constraints and operational indexes', () => {
    const sql = fs.readFileSync(path.join(root, 'database', 'anhtraistore.sql'), 'utf8');
    const requiredDefinitions = [
        /CREATE TABLE IF NOT EXISTS contacts[\s\S]*?user_id INT DEFAULT NULL[\s\S]*?CONSTRAINT fk_contacts_user FOREIGN KEY \(user_id\) REFERENCES users\(id\) ON DELETE SET NULL/,
        /variant_identity INT NOT NULL DEFAULT 0/,
        /UNIQUE KEY uq_cart_user_product_variant \(user_id, product_id, variant_identity\)/,
        /UNIQUE KEY uq_reviews_user_product \(user_id, product_id\)/,
        /UNIQUE KEY uq_user_coupons_user_coupon \(user_id, coupon_id\)/,
        /UNIQUE KEY uq_orders_payment_code \(payment_code\)/,
        /CONSTRAINT fk_user_coupons_order FOREIGN KEY \(order_id\) REFERENCES orders\(id\) ON DELETE SET NULL/,
        /INDEX idx_orders_user_created \(user_id, created_at\)/,
        /INDEX idx_orders_status_created \(status, created_at\)/,
        /INDEX idx_conversations_user_activity \(user_id, last_message_at\)/,
        /INDEX idx_conversations_status_activity \(status, last_message_at\)/,
        /INDEX idx_messages_conversation_created \(conversation_id, created_at, id\)/,
        /CREATE TABLE IF NOT EXISTS sessions/,
        /CREATE TABLE IF NOT EXISTS rate_limit_buckets/,
        /CREATE TABLE IF NOT EXISTS background_jobs/
    ];
    requiredDefinitions.forEach(pattern => assert.match(sql, pattern));
    assert.match(sql, /INFORMATION_SCHEMA\.COLUMNS[\s\S]*?TABLE_NAME = 'contacts'[\s\S]*?COLUMN_NAME = 'user_id'/);
    assert.match(sql, /ALTER TABLE contacts ADD COLUMN user_id INT NULL AFTER id/);
    assert.match(sql, /SET @duplicate_coupon_groups = \([\s\S]*?HAVING COUNT\(\*\) > 1/);
    assert.match(sql, /Skipped uq_user_coupons_user_coupon: duplicate coupon history must be resolved first/);
});

test('schema SQL contains the schema, upgrade blocks and migration history', async () => {
    const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    assert.equal(packageJson.scripts.migrate, 'node src/config/migrate.js');
    const { loadSchemaUpgrade } = require('../src/config/migrate');
    const upgrade = await loadSchemaUpgrade();
    assert.deepEqual(
        fs.readdirSync(path.join(root, 'database')).filter(name => name.endsWith('.sql')).sort(),
        ['anhtraistore.sql']
    );
    const schema = fs.readFileSync(path.join(root, 'database', 'anhtraistore.sql'), 'utf8');
    assert.doesNotMatch(schema, /00[1-3]_[a-z0-9_-]+\.sql/i);
    assert.match(schema, /shipping_method ENUM\('standard','express'\)/);
    assert.match(upgrade.sql, /estimated_delivery_to/);
    assert.match(upgrade.sql, /ALTER TABLE contacts ADD COLUMN user_id/);
    assert.ok(schema.includes(`('${upgrade.name}', '${upgrade.checksum}')`));
    assert.doesNotMatch(upgrade.sql, /TRUNCATE\s+TABLE|INSERT\s+INTO\s+(?:users|products|coupons)/i);
    const runner = fs.readFileSync(path.join(root, 'src', 'config', 'migrate.js'), 'utf8');
    assert.match(runner, /CREATE TABLE IF NOT EXISTS schema_migrations/);
    assert.match(runner, /GET_LOCK/);
    assert.match(runner, /checksum thay đổi/);
    assert.match(runner, /DURABLE RUNTIME UPGRADE/);
    assert.match(runner, /UTF8MB4 UPGRADE/);
});

test('migration checksums stay stable between Windows and Linux line endings', async () => {
    const { checksum } = require('../src/config/migrate');
    const { sql } = await require('../src/config/migrate').loadSchemaUpgrade();
    const unixSql = sql.replace(/\r\n/g, '\n');
    assert.equal(checksum(unixSql), checksum(unixSql.replace(/\n/g, '\r\n')));
});

async function migrationDatabase(storedChecksum, rejectMigration = false, legacyHistory = []) {
    const upgrades = await require('../src/config/migrate').loadSchemaUpgrades();
    const upgradeSql = new Set(upgrades.map(upgrade => upgrade.sql));
    const name = 'merged_schema_upgrade';
    const history = new Map(legacyHistory);
    if (storedChecksum) history.set(name, storedChecksum);
    const events = [];
    let executions = 0;
    let closed = false;
    return {
        history, events,
        get executions() { return executions; },
        get closed() { return closed; },
        async query(sql, params) {
            if (sql.includes('GET_LOCK')) return [[{ acquired: 1 }]];
            if (sql.includes('RELEASE_LOCK')) { events.push('unlock'); return [[{ released: 1 }]]; }
            if (sql.includes('CREATE TABLE IF NOT EXISTS schema_migrations')) return [[]];
            if (sql.includes('FROM INFORMATION_SCHEMA.COLUMNS') && sql.includes("TABLE_NAME = 'schema_migrations'")) {
                return [[{ max_length: 191 }]];
            }
            if (sql === 'SELECT name, checksum FROM schema_migrations') {
                return [[...history].map(([migrationName, digest]) => ({ name: migrationName, checksum: digest }))];
            }
            if (upgradeSql.has(sql)) {
                assert.doesNotMatch(sql, /TRUNCATE\s+TABLE|INSERT\s+INTO\s+(?:users|products|coupons)/i);
                executions++;
                if (rejectMigration) throw new Error('Simulated DDL failure');
                return [[]];
            }
            if (sql.startsWith('INSERT INTO schema_migrations')) {
                history.set(params[0], params[1]);
                return [{ affectedRows: 1 }];
            }
            throw new Error('Unexpected migration query');
        },
        async beginTransaction() { events.push('begin'); },
        async commit() { events.push('commit'); },
        async rollback() { events.push('rollback'); },
        async end() { closed = true; }
    };
}

test('schema upgrades run once and ignore unrelated historical records', async () => {
    const { migrate, loadSchemaUpgrades } = require('../src/config/migrate');
    const upgrades = await loadSchemaUpgrades();
    const { checksum: currentChecksum } = upgrades[0];
    for (const scenario of [
        { previous: undefined, legacy: [] },
        { previous: undefined, legacy: [['legacy_migration', 'legacy-checksum']] },
        { previous: currentChecksum, legacy: [] }
    ]) {
        const { previous, legacy } = scenario;
        const database = await migrationDatabase(previous, false, legacy);
        await migrate({ createConnection: async () => database });
        upgrades.forEach(upgrade => assert.equal(database.history.get(upgrade.name), upgrade.checksum));
        legacy.forEach(([legacyName, digest]) => assert.equal(database.history.get(legacyName), digest));
        const expectedExecutions = upgrades.length - (previous === currentChecksum ? 1 : 0);
        assert.equal(database.executions, expectedExecutions);
        assert.equal(database.closed, true);
        assert.equal(database.events.at(-1), 'unlock');
        await migrate({ createConnection: async () => database });
        assert.equal(database.executions, expectedExecutions);
    }
});

test('merged upgrade rejects checksum changes and retains history when SQL fails', async () => {
    const { migrate } = require('../src/config/migrate');
    const changed = await migrationDatabase('unknown-checksum');
    await assert.rejects(migrate({ createConnection: async () => changed }), /checksum thay đổi/);
    assert.equal(changed.executions, 0);
    assert.equal(changed.history.get('merged_schema_upgrade'), 'unknown-checksum');
    assert.equal(changed.closed, true);

    const failed = await migrationDatabase(undefined, true, [['legacy_migration', 'legacy-checksum']]);
    await assert.rejects(migrate({ createConnection: async () => failed }), /Simulated DDL failure/);
    assert.equal(failed.history.get('legacy_migration'), 'legacy-checksum');
    assert.equal(failed.history.has('merged_schema_upgrade'), false);
    assert.deepEqual(failed.events, ['begin', 'rollback', 'unlock']);
    assert.equal(failed.closed, true);
});

test('shared request validation normalizes input and returns structured field errors', () => {
    const { validateBody, stringField, emailField, integerField } = require('../src/middleware/validate');
    const middleware = validateBody({
        name: stringField({ required: true, min: 2, max: 20, label: 'Tên' }),
        email: emailField({ required: true }),
        quantity: integerField({ required: true, min: 1, max: 5, label: 'Số lượng' })
    });
    const valid = { body: { name: '  An  ', email: ' USER@Example.COM ', quantity: '2' } };
    let validError;
    middleware(valid, {}, error => { validError = error; });
    assert.equal(validError, undefined);
    assert.deepEqual(valid.body, { name: 'An', email: 'user@example.com', quantity: 2 });

    const invalid = { body: { name: '', email: 'invalid', quantity: 9 } };
    let invalidError;
    middleware(invalid, {}, error => { invalidError = error; });
    assert.equal(invalidError.status, 400);
    assert.equal(invalidError.code, 'VALIDATION_ERROR');
    assert.equal(invalidError.details.fields.length, 3);
});

test('CSRF middleware rejects foreign browser writes and allows same-origin writes', () => {
    const { csrfProtection } = require('../src/middleware/csrf');
    function request(origin, fetchSite = 'same-origin') {
        const headers = { host: 'localhost:3000', origin, 'sec-fetch-site': fetchSite };
        return {
            method: 'POST',
            protocol: 'http',
            get(name) { return headers[String(name).toLowerCase()]; }
        };
    }
    let sameOriginError;
    csrfProtection(request('http://localhost:3000'), {}, error => { sameOriginError = error; });
    assert.equal(sameOriginError, undefined);

    let foreignError;
    csrfProtection(request('https://attacker.example', 'cross-site'), {}, error => { foreignError = error; });
    assert.equal(foreignError.status, 403);
    assert.equal(foreignError.code, 'CSRF_ORIGIN_REJECTED');
});

test('security headers include a restrictive content security policy', () => {
    const { securityHeaders } = require('../src/middleware/security');
    const headers = new Map();
    securityHeaders({ path: '/' }, { setHeader(name, value) { headers.set(name, value); } }, () => {});
    const policy = headers.get('Content-Security-Policy');
    assert.match(policy, /default-src 'self'/);
    assert.match(policy, /object-src 'none'/);
    assert.match(policy, /frame-ancestors 'none'/);
    assert.match(policy, /img-src 'self' data: blob: https:\/\/res\.cloudinary\.com/);
});

test('every admin page uses only the rebuilt shared admin interface', () => {
    const adminDir = path.join(root, 'views', 'admin');
    const pages = fs.readdirSync(adminDir).filter(name => name.endsWith('.html'));
    for (const page of pages) {
        const html = fs.readFileSync(path.join(adminDir, page), 'utf8');
        assert.match(html, /<link rel="stylesheet" href="\/css\/admin\.css(?:\?[^\"]*)?">/);
        assert.match(html, /<script src="\/js\/admin-ui\.js(?:\?[^\"]*)?"><\/script>/);
        assert.match(html, /<body class="[^"]*\badmin-shell\b[^"]*">/);
        assert.doesNotMatch(html, /<style[\s>]/);
        assert.doesNotMatch(html, /admin-v3\.css/);
        assert.ok(html.indexOf('/css/admin.css') < html.indexOf('</head>'));
        assert.ok(html.indexOf('/js/admin-ui.js') < html.indexOf('</body>'));
    }
    const sharedScript = fs.readFileSync(path.join(root, 'public', 'js', 'admin-ui.js'), 'utf8');
    assert.doesNotThrow(() => new vm.Script(sharedScript));
});

test('home product cards disable cart actions and show a badge when stock is depleted', () => {
    const html = fs.readFileSync(path.join(root, 'views', 'index.html'), 'utf8');
    const script = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)]
        .map(match => match[1])
        .find(source => source.includes('function createProductCard'));
    const context = vm.createContext({
        console,
        document: { addEventListener() {}, getElementById() { return null; } },
        formatPrice(value) { return String(value); },
        fetch: async () => ({ json: async () => ({}) }),
        setInterval() {},
        clearInterval() {}
    });
    vm.runInContext(script, context);

    const soldOut = context.createProductCard({
        id: 1, name: 'Điện thoại hết hàng', price: 1000, old_price: null,
        discount_percent: 0, stock: '0', thumbnail: null, brand_name: 'Test'
    });
    assert.match(soldOut, /home-stock-badge[^>]*>Hết hàng</);
    assert.match(soldOut, /<button\b[^>]*aria-label="Hết hàng"[^>]*\sdisabled(?:\s|>)/);
    assert.doesNotMatch(soldOut, /onclick="addToCart\(/);

    const available = context.createProductCard({
        id: 2, name: 'Điện thoại còn hàng', price: 1000, old_price: null,
        discount_percent: 0, stock: '3', thumbnail: null, brand_name: 'Test'
    });
    assert.match(available, /onclick="addToCart\(2\)"/);
    assert.doesNotMatch(available, /home-stock-badge|<button\b[^>]*\sdisabled(?:\s|>)/);

    const malicious = context.createProductCard({
        id: 3,
        name: '<img src=x onerror=alert(1)>',
        brand_name: '<script>alert(1)</script>',
        price: 1000,
        old_price: null,
        discount_percent: 0,
        stock: 1,
        thumbnail: 'phone.jpg'
    });
    assert.doesNotMatch(malicious, /<script>|<img src=x onerror/);
    assert.match(malicious, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('product descriptions and promotion fallbacks escape API-provided HTML', () => {
    const productDetail = fs.readFileSync(path.join(root, 'views', 'product-detail.html'), 'utf8');
    const home = fs.readFileSync(path.join(root, 'views', 'index.html'), 'utf8');
    assert.match(productDetail, /escapeHtml\(product\.description \|\| 'Chưa có mô tả/);
    assert.match(home, /escapeHtml\(mainPromo\.title \|\| ''\)/);
    assert.match(home, /escapeHtml\(p\.description \|\| ''\)/);
    assert.match(home, /safeInternalLink\(p\.link_url\)/);
});

function loadPage(name, search = '') {
    const html = fs.readFileSync(path.join(root, 'views', name + '.html'), 'utf8');
    const script = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)]
        .map(m => m[1]).find(source => source.includes('let currentFilters ='));
    const elements = new Map();
    const groups = { brand: [], discount: [] };
    const element = () => ({ value: '', hidden: true, children: [], entries: [], style: {},
        addEventListener() {}, setAttribute() {},
        appendChild(child) { this.children.push(child); },
        replaceChildren() { this.children = []; }
    });
    const document = {
        addEventListener() {}, createElement: element,
        getElementById(id) {
            if (!elements.has(id)) elements.set(id, element());
            return elements.get(id);
        },
        querySelector(selector) {
            if (selector === '#storageFilter .filter-header-title') return this.getElementById('storageFilterTitle');
            throw new Error('Unexpected selector: ' + selector);
        },
        querySelectorAll(selector) { return groups[selector.match(/name="(\w+)"/)[1]] || []; }
    };
    const location = { search, href: '' };
    const context = vm.createContext({ document, URLSearchParams, console,
        window: { location, addEventListener() {}, history: { replaceState(a, b, url) { location.href = url; } } },
        FormData: class {
            constructor(form) { this.params = new URLSearchParams(form.entries); }
            get(key) { return this.params.get(key); }
            getAll(key) { return this.params.getAll(key); }
        }
    });
    vm.runInContext(script, context);
    return { context, groups, document, location,
        run(source) { return vm.runInContext(source, context); },
        params() { return new URL(location.href, 'http://localhost').searchParams; },
        input(id, value) { document.getElementById(id).value = value; },
        form(entries) { document.getElementById('filterForm').entries = entries; }
    };
}

test('product URL keeps all selected brands/RAM/storage when paging', () => {
    const page = loadPage('products', '?brand=apple&brand=2&ram=8&ram=12GB&storage=256GB&storage=512GB&price_min=1000000&price_max=20000000&sort=price_desc&q=phone&page=2');
    page.run('parseURLParams(); goPage(3)');
    const params = page.params();
    assert.deepEqual(params.getAll('brand'), ['apple', '2']);
    assert.deepEqual(params.getAll('ram'), ['8GB', '12GB']);
    assert.deepEqual(params.getAll('storage'), ['256GB', '512GB']);
    assert.equal(params.get('sort'), 'price_desc');
    assert.equal(params.get('price_min'), '1000000');
    assert.equal(params.get('q'), 'phone');
    assert.equal(params.get('page'), '3');
});

test('checkbox change and submit retain price, search, sort and reset page', () => {
    const page = loadPage('products', '?page=5&featured=1');
    page.run('parseURLParams()');
    page.form([['category', 'dien-thoai'], ['brand', '1'], ['brand', '2'], ['ram', '8GB'], ['storage', '256GB'], ['q', 'Galaxy']]);
    page.input('priceMin', '5.000.000');
    page.input('priceMax', '30.000.000');
    page.input('sortSelect', 'price_asc');
    page.run('autoApplyFilter()');
    const params = page.params();
    assert.deepEqual(params.getAll('brand'), ['1', '2']);
    assert.equal(params.get('price_min'), '5000000');
    assert.equal(params.get('price_max'), '30000000');
    assert.equal(params.get('q'), 'Galaxy');
    assert.equal(params.get('sort'), 'price_asc');
    assert.equal(params.get('featured'), '1');
    assert.equal(params.get('page'), null);
});

test('removing tags does not restore old form values', () => {
    const page = loadPage('products', '?brand=1&brand=2&price_min=5000000&sort=discount');
    page.run('parseURLParams()');
    page.form([['brand', '1'], ['brand', '2']]);
    page.run("removeFilter('brand', '1'); removeFilter('price_min')");
    assert.deepEqual(page.params().getAll('brand'), ['2']);
    assert.equal(page.params().get('price_min'), null);
    assert.equal(page.params().get('sort'), 'discount');
});

test('invalid/reversed prices show an error instead of navigating', () => {
    for (const [min, max] of [['20000000', '1000000'], ['abc', ''], ['-1', ''], ['1,5', '']]) {
        const page = loadPage('products');
        page.input('priceMin', min);
        page.input('priceMax', max);
        page.run('applyFilters()');
        assert.equal(page.location.href, '');
        assert.equal(page.document.getElementById('filterError').hidden, false);
    }
});

test('RAM/brand checkboxes restore every URL choice, including slug links', () => {
    const page = loadPage('products', '?brand=apple&brand=2&ram=8&ram=12GB&storage=256GB&storage=512GB');
    page.run(`parseURLParams(); renderFilters({ categories: [],
        brands: [{id:1,name:'Apple',slug:'apple'},{id:2,name:'Samsung',slug:'samsung'}],
        rams:['8GB','12GB','16GB'], storages:['256GB','512GB'] })`);
    for (const [id, count] of [['brandFilters', 2], ['ramFilters', 2], ['storageFilters', 2]]) {
        assert.equal((page.document.getElementById(id).innerHTML.match(/ checked/g) || []).length, count);
    }
});

test('promotion filters combine multiple brands, price, discount and sort', () => {
    const page = loadPage('promotions', '?brand=apple&brand=2&discount=10&price_max=200&sort=price_desc');
    page.run(`allBrands = [{id:1,name:'Apple',slug:'apple'}, {id:2,name:'Samsung',slug:'samsung'}];
        allProducts = [
            {id:1,brand_id:1,price:100,discount_percent:15},
            {id:2,brand_id:2,price:200,discount_percent:20},
            {id:3,brand_id:3,price:100,discount_percent:30},
            {id:4,brand_id:1,price:300,discount_percent:15},
            {id:5,brand_id:1,price:100,discount_percent:5}];
        renderProducts = products => { globalThis.rendered = products.map(p => p.id); };
        parseURLParams(); applyFiltersAndRender(); buildUrlFromFilters();`);
    assert.deepEqual(plain(page.context.rendered), [2, 1]);
    assert.deepEqual(page.params().getAll('brand'), ['apple', '2']);
    page.run("removeFilter('brand', 'apple')");
    assert.deepEqual(plain(page.context.rendered), [2]);
});

test('removed promotion filters clear their checked form controls', () => {
    const page = loadPage('promotions', '?brand=1&discount=20');
    page.groups.brand.push({ value: '1', checked: true });
    page.groups.discount.push({ value: '0', checked: false }, { value: '20', checked: true });
    page.run("parseURLParams(); removeFilter('brand'); removeFilter('discount')");
    assert.equal(page.groups.brand[0].checked, false);
    assert.equal(page.groups.discount[0].checked, true);
    assert.equal(page.groups.discount[1].checked, false);
});

test('promotion loading includes results beyond the first 200 products', async () => {
    const page = loadPage('promotions');
    const calls = [];
    page.context.fetch = async url => {
        calls.push(url);
        const id = Number(new URL(url, 'http://localhost').searchParams.get('page'));
        return { ok: true, json: async () => ({ products: [{ id, discount_percent: 10 }], totalPages: 2 }) };
    };
    page.run('applyFiltersAndRender = () => {}');
    await page.run('loadPromotions()');
    assert.equal(calls.length, 2);
    assert.deepEqual(plain(page.run('allProducts.map(p => p.id)')), [1, 2]);
});

function adminDelete(query) {
    const filename = path.join(root, 'src', 'routes', 'admin.js');
    const localRequire = createRequire(filename);
    const context = vm.createContext({ module: { exports: {} }, __dirname: path.dirname(filename), console,
        require(name) {
            if (name === '../config/database') return { query };
            if (name === '../services/cloud-storage') return cloudStorageStub;
            return localRequire(name);
        }
    });
    vm.runInContext(fs.readFileSync(filename, 'utf8'), context);
    return context.module.exports.stack.find(layer => layer.route?.path === '/products/:id' && layer.route.methods.delete).route;
}

async function callDelete(route, id, role = 'admin') {
    const req = { params: { id }, session: { user_id: 1, role }, method: 'DELETE', headers: {}, get() {} };
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    let authorized = false;
    route.stack[0].handle(req, res, () => { authorized = true; });
    if (authorized) await route.stack[1].handle(req, res);
    return res;
}

test('ordered product deletion preserves gallery and returns a clear conflict', async () => {
    const calls = [];
    const route = adminDelete(async sql => {
        calls.push(sql);
        if (sql.startsWith('SELECT image_url')) return [[]];
        const error = new Error('Referenced by order_items');
        error.code = 'ER_ROW_IS_REFERENCED_2';
        error.errno = 1451;
        throw error;
    });
    const res = await callDelete(route, '1');
    assert.equal(res.statusCode, 409);
    assert.match(res.body.error, /đơn hàng/);
    assert.deepEqual(calls, [
        'SELECT image_url FROM product_images WHERE product_id = ?',
        'DELETE FROM products WHERE id = ?'
    ]);
});

test('unreferenced product deletion succeeds; missing products return 404', async () => {
    for (const [affectedRows, status] of [[1, 200], [0, 404]]) {
        const route = adminDelete(async sql => sql.startsWith('SELECT image_url') ? [[]] : [{ affectedRows }]);
        assert.equal((await callDelete(route, '1')).statusCode, status);
    }
});

test('invalid ID and non-admin requests cannot delete products', async () => {
    let calls = 0;
    const route = adminDelete(async () => { calls++; return [{ affectedRows: 1 }]; });
    assert.equal((await callDelete(route, '0')).statusCode, 400);
    assert.equal((await callDelete(route, 'abc')).statusCode, 400);
    assert.equal((await callDelete(route, '1', 'customer')).statusCode, 401);
    assert.equal(calls, 0);
});

test('admin product detail supports databases without product_images.alt_text', async () => {
    const missingColumn = Object.assign(new Error("Unknown column 'alt_text' in 'field list'"), {
        code: 'ER_BAD_FIELD_ERROR',
        sqlMessage: "Unknown column 'alt_text' in 'field list'"
    });
    const queries = [];
    const pool = { async query(sql) {
        queries.push(sql);
        if (sql.startsWith('SELECT * FROM products')) return [[{ id: 65, name: 'Phone' }]];
        if (sql.includes('image_url, alt_text')) throw missingColumn;
        if (sql.includes('FROM product_images')) return [[{
            id: 7, image_url: 'phone.jpg', is_primary: 1, sort_order: 1
        }]];
        if (sql.includes('FROM product_variants')) return [[]];
        throw new Error('Unexpected query: ' + sql);
    } };
    const filename = path.join(root, 'src', 'routes', 'admin.js');
    const route = loadRoute(filename, '/products/:id', 'get', pool);
    const res = jsonResponse();

    await route.stack.at(-1).handle({ params: { id: '65' } }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.images[0].alt_text, null);
    assert.ok(queries.some(sql => sql.includes('image_url, alt_text')));
    assert.ok(queries.some(sql => sql.includes('image_url, is_primary')));
});

test('product update keeps selected old images, adds new files and stores unchecked featured state', async () => {
    const filename = path.join(root, 'src', 'routes', 'admin.js');
    const localRequire = createRequire(filename);
    let updateParams;
    let galleryValues;
    const connection = {
        async beginTransaction() {},
        async commit() {},
        async rollback() {},
        release() {},
        async query(sql, params) {
            if (sql.startsWith('SELECT name, thumbnail')) return [[{ name: 'Phone', thumbnail: 'old-a.jpg', stock: 5 }]];
            if (sql.startsWith('SELECT id, image_url')) return [[
                { id: 10, image_url: 'old-a.jpg' },
                { id: 11, image_url: 'old-b.jpg' }
            ]];
            if (sql.startsWith('UPDATE products SET')) {
                updateParams = params;
                return [{ affectedRows: 1 }];
            }
            if (sql === 'SELECT stock FROM products WHERE id = ?') {
                assert.deepEqual(plain(params), [1]);
                return [[{ stock: 5 }]];
            }
            if (sql.startsWith('DELETE FROM product_images')) return [{ affectedRows: 2 }];
            if (sql.startsWith('INSERT INTO product_images')) {
                galleryValues = params[0];
                return [{ affectedRows: 2 }];
            }
            if (sql.startsWith('INSERT INTO inventory_movements')) return [{ insertId: 1 }];
            throw new Error('Unexpected connection query: ' + sql);
        }
    };
    const pool = {
        async query(sql) {
            if (sql.includes('FROM brands') || sql.includes('FROM categories')) return [[{ id: 1 }]];
            throw new Error('Unexpected pool query: ' + sql);
        },
        async getConnection() { return connection; }
    };
    const context = vm.createContext({ module: { exports: {} }, __dirname: path.dirname(filename), console,
        require(name) {
            if (name === '../config/database') return pool;
            if (name === '../services/cloud-storage') return cloudStorageStub;
            if (name === '../config/mail') return { async sendEmail() { return true; } };
            if (name === '../services/background-jobs') return { enqueue() { return 'test-email-job'; } };
            return localRequire(name);
        }
    });
    vm.runInContext(fs.readFileSync(filename, 'utf8'), context);
    const route = context.module.exports.stack.find(layer => layer.route?.path === '/products/:id' && layer.route.methods.put).route;
    const req = {
        params: { id: '1' },
        session: { user_id: 7, role: 'admin' },
        body: {
            name: 'Phone', brand_id: '1', category_id: '1', price: '1000000', old_price: '1200000',
            discount_percent: '17', description: '', ram: '8GB', storage: '256GB', stock: '5',
            is_featured: 'false', os: '', chipset: '', cpu: '', gpu: '', screen_size: '', screen_resolution: '',
            galleryManifest: JSON.stringify([{ type: 'existing', id: 10 }, { type: 'new', uploadIndex: 0 }]),
            primaryImageIndex: '1'
        },
        files: [{
            filename: 'anhtraisstore/products/new',
            path: 'https://res.cloudinary.com/demo/image/upload/v1/anhtraisstore/products/new.png',
            cloudinaryPublicId: 'anhtraisstore/products/new'
        }]
    };
    const res = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; }
    };

    await route.stack[2].handle(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(updateParams[7], 'https://res.cloudinary.com/demo/image/upload/v1/anhtraisstore/products/new.png');
    assert.equal(updateParams[9], 0);
    assert.deepEqual(plain(galleryValues), [
        [1, 'old-a.jpg', null, 0, 1],
        [1, 'https://res.cloudinary.com/demo/image/upload/v1/anhtraisstore/products/new.png', null, 1, 2]
    ]);
});

test('admin product gallery compares database image IDs consistently and supports legacy thumbnails', () => {
    const html = fs.readFileSync(path.join(root, 'views', 'admin', 'products.html'), 'utf8');
    assert.match(html, /String\(img\.id\) !== String\(id\)/);
    assert.match(html, /String\(img\.id\) === String\(id\)/);
    assert.match(html, /type: 'current_thumbnail'/);
    assert.match(html, /hasStoredPrimary \? img\.is_primary == 1 : index === 0/);
});

test('all inline page scripts have valid JavaScript syntax', () => {
    let scriptCount = 0;
    function walk(directory) {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            const filename = path.join(directory, entry.name);
            if (entry.isDirectory()) {
                walk(filename);
            } else if (filename.endsWith('.html')) {
                const html = fs.readFileSync(filename, 'utf8');
                for (const match of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) {
                    if (!match[1].trim()) continue;
                    assert.doesNotThrow(() => new Function(match[1]), `Invalid inline script in ${filename}`);
                    scriptCount++;
                }
            }
        }
    }
    walk(path.join(root, 'views'));
    assert.ok(scriptCount > 0);
});

test('admin uses the storefront palette and banner toast starts hidden', () => {
    const css = fs.readFileSync(path.join(root, 'public', 'css', 'admin.css'), 'utf8');
    const banners = fs.readFileSync(path.join(root, 'views', 'admin', 'banners.html'), 'utf8');
    const dashboard = fs.readFileSync(path.join(root, 'views', 'admin', 'index.html'), 'utf8');
    assert.match(css, /--primary:\s*#1676D2/i);
    assert.match(css, /--primary-dark:\s*#0F5EAE/i);
    assert.match(css, /--primary-light:\s*#4597E7/i);
    assert.match(css, /--success:\s*#10B981/i);
    assert.match(css, /--warning:\s*#F59E0B/i);
    assert.match(css, /--danger:\s*#EF4444/i);
    assert.match(css, /\.stat-card:nth-child\(n\)[^{]*\{[^}]*background:\s*#fff;/s);
    assert.match(css, /\.toast\s*\{[^}]*opacity:\s*0[^}]*visibility:\s*hidden/s);
    assert.match(banners, /let toastTimer = null/);
    assert.match(banners, /clearTimeout\(toastTimer\)/);
    assert.match(dashboard, /class="low-stock-alert collapsed"/);
    assert.match(dashboard, /message\.textContent = `\$\{totalItems\} mục cần xử lý`/);
    assert.doesNotMatch(dashboard, /message\.innerHTML = allParts\.join/);
    assert.match(dashboard, /id="operationsGrid"/);
    assert.match(dashboard, /id="primaryCharts"/);
    assert.match(dashboard, /id="topCustomersSection"/);
    assert.match(dashboard, /\^https:\\\/\\\/res\\\.cloudinary\\\.com/);
    assert.match(css, /#operationsGrid\s*\{\s*order:\s*4/);
    assert.match(css, /#topCustomersSection\s*\{\s*order:\s*7/);
    assert.match(dashboard, />\s*Top 5 sản phẩm bán chạy\s*</);
    assert.doesNotMatch(dashboard, />\s*Top sản phẩm\s*</);
    assert.doesNotMatch(dashboard, /id="topProductsList"/);
    assert.match(dashboard, /id="operationsGrid" class="dashboard-grid dashboard-grid-operations"/);
    assert.ok(dashboard.indexOf('id="operationsGrid"') < dashboard.indexOf('id="topCustomersSection"'));
    assert.match(dashboard, /orders\.slice\(0, 5\)/);
    assert.match(css, /\.dashboard-page \.stat-card \{ min-height: 122px/);
    assert.equal((dashboard.match(/document\.addEventListener\('DOMContentLoaded'/g) || []).length, 1);
});

test('review comments keep customer text separate from the admin reply', () => {
    const { parseReviewComment, serializeReviewComment } = require('../src/core/review-comment');
    const stored = serializeReviewComment('Sản phẩm tốt', 'Cảm ơn bạn đã đánh giá!');
    assert.deepEqual(parseReviewComment(stored), {
        comment: 'Sản phẩm tốt',
        admin_reply: 'Cảm ơn bạn đã đánh giá!'
    });
    assert.equal(serializeReviewComment(stored, 'Phản hồi đã sửa').match(/ANHTRAISTORE_ADMIN_REPLY/g).length, 1);
});

test('only delivered buyers can review and the gallery scrolls horizontally', async () => {
    const productPage = fs.readFileSync(path.join(root, 'views', 'product-detail.html'), 'utf8');
    const apiRoute = fs.readFileSync(path.join(root, 'src', 'routes', 'api.js'), 'utf8');
    const productCss = fs.readFileSync(path.join(root, 'public', 'css', 'pages', 'product-detail.css'), 'utf8');
    assert.match(productPage, /reviewEligibility\.canReview/);
    for (const scenario of [
        { userId: null, delivered: false, hasReview: false, canReview: false },
        { userId: 7, delivered: false, hasReview: false, canReview: false },
        { userId: 7, delivered: true, hasReview: false, canReview: true },
        { userId: 7, delivered: true, hasReview: true, canReview: false }
    ]) {
        const pool = { async query(sql, params) {
            if (sql.includes('FROM products p')) return [[{ id: 1, name: 'Phone', category_id: null }]];
            if (sql.includes('FROM product_images') || sql.includes('FROM product_variants')) return [[]];
            if (sql.startsWith('SELECT entry_type FROM reviews')) {
                assert.deepEqual(plain(params), ['1', scenario.userId]);
                return [scenario.hasReview ? [{ entry_type: 'review' }] : [{ entry_type: 'question' }]];
            }
            if (sql.includes('FROM order_items oi JOIN orders o')) {
                assert.match(sql, /o\.status = 'delivered'/);
                assert.deepEqual(plain(params), [scenario.userId, '1']);
                return [scenario.delivered ? [{ id: 10 }] : []];
            }
            if (sql.includes('FROM reviews r')) return [[]];
            throw new Error('Unexpected query: ' + sql);
        } };
        const route = loadRoute(path.join(root, 'src', 'routes', 'products.js'), '/:id', 'get', pool);
        const res = jsonResponse();
        await route.stack[0].handle({ params: { id: '1' }, session: { user_id: scenario.userId } }, res);
        assert.equal(res.statusCode, 200);
        assert.equal(res.body.reviewEligibility.isDeliveredBuyer, scenario.delivered);
        assert.equal(res.body.reviewEligibility.canReview, scenario.canReview);
    }
    assert.match(apiRoute, /deliveredPurchases/);
    assert.match(apiRoute, /status = 'delivered'/);
    assert.match(productCss, /\.product-reference-page \.detail-img-thumbs[\s\S]*?overflow-x:\s*auto/);
    assert.match(productCss, /\.product-reference-page \.thumb-item[\s\S]*?flex:\s*0 0 92px/);
});

test('admin can see reviewer identity and persist a review reply without a schema change', async () => {
    const selected = [];
    const updated = [];
    const pool = {
        async query(sql, params) {
            if (sql.includes('LEFT JOIN users')) {
                selected.push(sql);
                return [[{
                    id: 7, user_name: 'Nguyễn Văn An', user_email: 'an@example.com',
                    product_name: 'Điện thoại A', comment: 'Rất tốt\n\n[[ANHTRAISTORE_ADMIN_REPLY]]\nCảm ơn bạn'
                }]];
            }
            if (sql.startsWith('SELECT comment FROM reviews')) return [[{ comment: 'Rất tốt' }]];
            if (sql.startsWith('UPDATE reviews SET comment')) {
                updated.push(params);
                return [{ affectedRows: 1 }];
            }
            throw new Error('Unexpected query: ' + sql);
        }
    };
    const listRoute = loadRoute(path.join(root, 'src', 'routes', 'admin.js'), '/reviews/list', 'get', pool);
    const listResponse = jsonResponse();
    await listRoute.stack[1].handle({}, listResponse);
    assert.match(selected[0], /u\.full_name AS user_name/);
    assert.equal(listResponse.body.reviews[0].user_name, 'Nguyễn Văn An');
    assert.equal(listResponse.body.reviews[0].admin_reply, 'Cảm ơn bạn');
    assert.equal(listResponse.body.reviews[0].comment, 'Rất tốt');

    const replyRoute = loadRoute(path.join(root, 'src', 'routes', 'admin.js'), '/reviews/:id/reply', 'put', pool);
    const replyResponse = jsonResponse();
    await replyRoute.stack[1].handle({ params: { id: '7' }, body: { reply: 'Shop cảm ơn bạn!' } }, replyResponse);
    assert.equal(replyResponse.body.success, true);
    assert.match(updated[0][0], /\[\[ANHTRAISTORE_ADMIN_REPLY\]\]/);
    assert.match(updated[0][0], /Shop cảm ơn bạn!/);
    assert.equal(updated[0][1], 7);
});

test('admin review page defines HTML escaping and reports loading failures', () => {
    const page = fs.readFileSync(path.join(root, 'views', 'admin', 'reviews.html'), 'utf8');
    assert.match(page, /function escapeHtml\(value\)/);
    assert.match(page, /if \(!res\.ok\) throw new Error\(data\.error/);
    assert.match(page, /console\.error\('Load reviews error:', e\)/);
});

test('support chat reuses one conversation per account and persists the first message', async () => {
    const calls = [];
    let committed = false;
    let released = false;
    const connection = {
        async beginTransaction() {},
        async commit() { committed = true; },
        async rollback() {},
        release() { released = true; },
        async query(sql, params) {
            calls.push({ sql, params });
            if (sql.includes('INSERT INTO contacts')) return [{ insertId: 50 }];
            if (sql.includes('SELECT id FROM conversations')) return [[{ id: 7 }]];
            if (sql.includes('UPDATE conversations')) return [{ affectedRows: 1 }];
            if (sql.includes('INSERT INTO messages')) return [{ insertId: 90 }];
            if (sql.includes('SELECT * FROM messages')) {
                return [[{ id: 90, conversation_id: 7, sender_type: 'user', content: 'Cần hỗ trợ' }]];
            }
            throw new Error('Unexpected query: ' + sql);
        }
    };
    const pool = { async getConnection() { return connection; } };
    const route = loadRoute(path.join(root, 'src', 'routes', 'api.js'), '/contact', 'post', pool);
    const response = jsonResponse();
    const emitted = [];
    await route.stack.at(-1).handle({
        session: { user_id: 5 },
        body: { full_name: 'Khách', email: 'khach@example.com', phone: '', message: 'Cần hỗ trợ' },
        app: { get() { return { to() { return { emit(event, data) { emitted.push({ event, data }); } }; } }; } }
    }, response);

    assert.equal(response.body.conversation_id, 7);
    assert.equal(committed, true);
    assert.equal(released, true);
    assert.match(calls.find(call => call.sql.includes('SELECT id FROM conversations')).sql, /WHERE user_id = \?/);
    assert.deepEqual(Array.from(calls.find(call => call.sql.includes('INSERT INTO messages')).params), [7, 5, 'Cần hỗ trợ']);
    assert.equal(emitted[0].data.conversation_id, 7);
});

test('realtime chat releases sockets for the back-forward cache lifecycle', () => {
    const chatbox = fs.readFileSync(path.join(root, 'views', 'components', 'ai-chatbox.html'), 'utf8');
    assert.match(chatbox, /closeOnBeforeunload:\s*true/);
    assert.match(chatbox, /addEventListener\('pagehide'[\s\S]*?socket\.disconnect\(\)/);
    assert.match(chatbox, /addEventListener\('pageshow'[\s\S]*?event\.persisted[\s\S]*?socket\.connect\(\)/);
});

test('customer chat is session-scoped while admin history is grouped by account', () => {
    const source = fs.readFileSync(path.join(root, 'src', 'routes', 'messages.js'), 'utf8');
    assert.match(source, /support_chat_started_at/);
    assert.match(source, /related\.user_id = \? AND m\.created_at >= \?/);
    assert.match(source, /SELECT current\.\*[\s\S]*JOIN conversations current ON current\.user_id = requested\.user_id/);
    assert.match(source, /WHERE c\.user_id IS NULL\s+OR NOT EXISTS/);
    assert.match(source, /FROM \(\s+SELECT m\.id[\s\S]*WHERE related\.user_id = \?[\s\S]*UNION ALL[\s\S]*existing\.content = ct\.message/);
    assert.match(source, /UPDATE conversations SET status = \? WHERE user_id = \?/);
    const widget = fs.readFileSync(path.join(root, 'views', 'components', 'ai-chatbox.html'), 'utf8');
    assert.match(widget, /currentConversationId = canonicalId/);
});

function loadRoute(filename, routePath, method, pool, overrides = {}) {
    const localRequire = createRequire(filename);
    const context = vm.createContext({ module: { exports: {} }, __dirname: path.dirname(filename), console, URL, process,
        require(name) {
            if (Object.prototype.hasOwnProperty.call(overrides, name)) return overrides[name];
            if (name === '../config/database') return pool;
            if (name === '../services/cloud-storage') return cloudStorageStub;
            if (name === '../config/mail') return { async sendEmail() { return true; } };
            if (name === '../services/background-jobs') return { enqueue() { return 'test-email-job'; } };
            return localRequire(name);
        }
    });
    vm.runInContext(fs.readFileSync(filename, 'utf8'), context);
    return context.module.exports.stack.find(layer => layer.route?.path === routePath && layer.route.methods[method]).route;
}

function jsonResponse() {
    return {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; }
    };
}

test('VIP20 rejects accounts below the delivered-spend requirement', async () => {
    const pool = { async query(sql) {
        if (sql.includes('SELECT * FROM coupons')) return [[{
            id: 3, code: 'VIP20', description: 'VIP', discount_type: 'percent', discount_value: 20,
            min_order_value: 3000000, max_discount: 1000000, usage_limit: 100, used_count: 0
        }]];
        if (sql.includes('FROM user_coupons')) return [[]];
        if (sql.includes('COALESCE(SUM(total_price)')) return [[{ total: 29999999 }]];
        throw new Error('Unexpected query: ' + sql);
    } };
    const route = loadRoute(path.join(root, 'src', 'routes', 'coupons.js'), '/validate', 'post', pool);
    const res = jsonResponse();
    await route.stack[0].handle({ body: { code: 'VIP20', order_total: 3000000 }, session: { user_id: 1 } }, res);
    assert.equal(res.statusCode, 403);
    assert.match(res.body.error, /30 triệu/);
});

test('FREESHIP is consistently presented as a 30K order discount', async () => {
    const pool = { async query(sql) {
        if (sql.includes('SELECT * FROM coupons')) return [[{
            id: 2, code: 'FREESHIP', description: 'Giảm phí vận chuyển', discount_type: 'fixed',
            discount_value: 30000, min_order_value: 500000, max_discount: null, usage_limit: null, used_count: 0
        }]];
        if (sql.includes('FROM user_coupons')) return [[]];
        throw new Error('Unexpected query: ' + sql);
    } };
    const route = loadRoute(path.join(root, 'src', 'routes', 'coupons.js'), '/validate', 'post', pool);
    const res = jsonResponse();
    await route.stack[0].handle({ body: { code: 'FREESHIP', order_total: 500000 }, session: { user_id: 1 } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.coupon.discount_amount, 30000);
    assert.equal(res.body.coupon.description, 'Giảm 30K cho đơn từ 500K');
});

test('available coupons exclude used, first-order-only and ineligible VIP codes', async () => {
    const pool = { async query(sql) {
        if (sql.includes('FROM coupons')) {
            assert.doesNotMatch(sql, /used_count < usage_limit/);
            assert.doesNotMatch(sql, /min_order_value, 0\) <= \?/);
            return [[
                { id: 1, code: 'PHONE15', discount_type: 'percent', discount_value: 15, min_order_value: 5000000, usage_limit: 50, used_count: 2 },
                { id: 2, code: 'WELCOME10', discount_type: 'percent', discount_value: 10, min_order_value: 1000000, usage_limit: 100, used_count: 3 },
                { id: 3, code: 'VIP20', discount_type: 'percent', discount_value: 20, min_order_value: 3000000, usage_limit: 100, used_count: 1 },
                { id: 4, code: 'FREESHIP', discount_type: 'fixed', discount_value: 30000, min_order_value: 500000, usage_limit: null, used_count: 8 },
                { id: 5, code: 'HIGHVALUE', discount_type: 'fixed', discount_value: 500000, min_order_value: 10000000, usage_limit: null, used_count: 0 },
                { id: 6, code: 'SOLDOUT', discount_type: 'fixed', discount_value: 100000, min_order_value: 0, usage_limit: 1, used_count: 1 }
            ]];
        }
        if (sql.includes('FROM user_coupons')) return [[{ coupon_id: 1 }]];
        if (sql.includes('SELECT id FROM orders')) return [[{ id: 9 }]];
        if (sql.includes('COALESCE(SUM(total_price)')) return [[{ total: 10000000 }]];
        throw new Error('Unexpected query: ' + sql);
    } };
    const route = loadRoute(path.join(root, 'src', 'routes', 'coupons.js'), '/available', 'get', pool);
    const res = jsonResponse();
    await route.stack[0].handle({ query: { order_total: '5000000' }, session: { user_id: 7 } }, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(plain(res.body.coupons.map(coupon => coupon.code)), ['FREESHIP']);
    assert.deepEqual(plain(res.body.unavailable.map(coupon => coupon.code)), [
        'PHONE15', 'WELCOME10', 'VIP20', 'HIGHVALUE', 'SOLDOUT'
    ]);
    assert.match(res.body.unavailable.find(coupon => coupon.code === 'PHONE15').reason, /đã sử dụng/);
    assert.match(res.body.unavailable.find(coupon => coupon.code === 'WELCOME10').reason, /đơn hàng đầu tiên/);
    assert.match(res.body.unavailable.find(coupon => coupon.code === 'VIP20').reason, /30 triệu/);
    assert.match(res.body.unavailable.find(coupon => coupon.code === 'HIGHVALUE').reason, /10\.000\.000/);
    assert.match(res.body.unavailable.find(coupon => coupon.code === 'SOLDOUT').reason, /hết lượt/);
});

test('checkout requests eligible coupons and validates minimum value from product subtotal', () => {
    const checkout = fs.readFileSync(path.join(root, 'public', 'js', 'checkout.js'), 'utf8');
    assert.match(checkout, /coupons\/available\?order_total=' \+ encodeURIComponent\(Number\(state\.cart\.total \|\| 0\)\)/);
    assert.match(checkout, /JSON\.stringify\(\{ code, order_total: Number\(state\.cart\.total \|\| 0\) \}\)/);
    assert.match(checkout, /state\.availableCoupons = Array\.isArray\(data\.coupons\)/);
    assert.match(checkout, /state\.unavailableCoupons = Array\.isArray\(data\.unavailable\)/);
    assert.match(checkout, /state\.coupon = null; renderCouponOptions\(\); renderOrderSummary\(\)/);
    assert.doesNotMatch(checkout, /order_total: totalBeforeDiscount/);
});

test('checkout progressively reveals delivery, payment and the final QR step', () => {
    const checkout = fs.readFileSync(path.join(root, 'public', 'js', 'checkout.js'), 'utf8');
    assert.match(checkout, /shippingStage\.hidden = !complete/);
    assert.match(checkout, /paymentStage'\)\.hidden = false/);
    assert.match(checkout, /renderQrPayment\(result\)/);
    assert.match(checkout, /window\.location\.href = '\/order\/' \+ result\.order_id/);
    assert.match(checkout, /STORE_ADDRESS = '123 Nguyễn Huệ, Quận 1, TP\. Hồ Chí Minh'/);
    const ordersRoute = fs.readFileSync(path.join(root, 'src', 'routes', 'orders.js'), 'utf8');
    assert.match(ordersRoute, /shippingFeeFor\(shippingMethod\)/);
    assert.match(ordersRoute, /estimated_delivery_from/);
    assert.match(ordersRoute, /v\.id AS variant_id, v\.id AS active_variant_id/);
});

test('cart and checkout consistently use shipping-method fees', () => {
    const cart = fs.readFileSync(path.join(root, 'views', 'cart.html'), 'utf8');
    const checkout = fs.readFileSync(path.join(root, 'public', 'js', 'checkout.js'), 'utf8');
    assert.match(cart, /const shippingFee = subtotal > 0 \? 30000 : 0/);
    assert.doesNotMatch(cart, /Bạn được miễn phí vận chuyển/);
    assert.match(checkout, /SHIPPING_FEES = \{ standard: 30000, express: 50000 \}/);
});

test('express delivery arrives before the standard window in every shipping region', () => {
    const { deliveryEstimate } = require('../public/js/shipping');
    const now = new Date('2026-11-27T03:00:00Z');
    const regions = [
        ['12 Nguyễn Huệ, Phường Bến Nghé, Quận 1, Thành phố Hồ Chí Minh', [2, 3], [1, 1]],
        ['Quận 10, TP.HCM', [2, 3], [1, 1]],
        ['Quận 11, Thành phố Hồ Chí Minh', [3, 4], [1, 2]],
        ['Quận 12, TP HCM', [3, 4], [1, 2]],
        ['Huyện Củ Chi, TPHCM', [3, 4], [1, 2]],
        ['Quận Bình Thạnh, Thành phố Hồ Chí Minh', [2, 3], [1, 1]],
        ['123 Quận 1, Phường 1, Quận 7, Thành phố Hồ Chí Minh', [3, 4], [1, 2]],
        ['Thành phố Biên Hòa, Tỉnh Đồng Nai', [3, 5], [1, 2]],
        ['Thành phố Thủ Dầu Một, Tỉnh Bình Dương', [3, 5], [1, 2]],
        ['Huyện Bến Lức, Tỉnh Long An', [3, 5], [1, 2]],
        ['Thành phố Tây Ninh, Tỉnh Tây Ninh', [3, 5], [1, 2]],
        ['Thành phố Vũng Tàu, Tỉnh Bà Rịa - Vũng Tàu', [3, 5], [1, 2]],
        ['Quận Hoàn Kiếm, Thành phố Hà Nội', [4, 7], [1, 3]],
        ['Quận Hải Châu, Thành phố Đà Nẵng', [4, 7], [1, 3]],
        ['123 Đồng Nai, Phường 1, Quận Ninh Kiều, Thành phố Cần Thơ', [4, 7], [1, 3]]
    ];
    for (const [address, standardDays, expressDays] of regions) {
        const standard = deliveryEstimate(address, 'standard', now);
        const express = deliveryEstimate(address, 'express', now);
        assert.deepEqual([standard.minDays, standard.maxDays], standardDays, address);
        assert.deepEqual([express.minDays, express.maxDays], expressDays, address);
        assert.ok(express.to < standard.from, address);
    }
});

test('shipping dates follow the Vietnam calendar across midnight and year boundaries', () => {
    const { deliveryEstimate, formatDeliveryRange, formatDeliveryDays } = require('../public/js/shipping');
    const address = 'Quận 1, Thành phố Hồ Chí Minh';
    const beforeMidnight = deliveryEstimate(address, 'express', new Date('2026-12-31T16:59:59Z'));
    const afterMidnight = deliveryEstimate(address, 'express', new Date('2026-12-31T17:00:00Z'));
    assert.equal(beforeMidnight.from, '2027-01-01');
    assert.equal(afterMidnight.from, '2027-01-02');
    assert.equal(afterMidnight.to, '2027-01-02');
    assert.equal(formatDeliveryDays(1, 1), '1 ngày');
    assert.equal(formatDeliveryDays(2, 3), '2-3 ngày');
    const options = { weekday: undefined, year: 'numeric' };
    assert.equal(formatDeliveryRange('2027-01-02', '2027-01-02', options), '02/01/2027');
    assert.equal(formatDeliveryRange('2027-01-02', '2027-01-03', options), '02/01/2027 - 03/01/2027');
    assert.equal(formatDeliveryRange('2027-01-01T17:00:00.000Z', '2027-01-01T17:00:00.000Z', options), '02/01/2027');
});

test('checkout renders the same shipping estimates as the order backend and refreshes the address', () => {
    const elements = new Map();
    const context = vm.createContext({
        window: {},
        document: {
            addEventListener() {},
            getElementById(id) {
                if (!elements.has(id)) elements.set(id, { textContent: '', innerHTML: '' });
                return elements.get(id);
            }
        },
        escapeHtml: value => String(value)
    });
    const shippingSource = fs.readFileSync(path.join(root, 'public/js/shipping.js'), 'utf8');
    vm.runInContext(shippingSource, context);
    context.window.StoreShipping = context.StoreShipping;
    const checkoutSource = fs.readFileSync(path.join(root, 'public/js/checkout.js'), 'utf8');
    vm.runInContext(checkoutSource.replace(/\}\)\(\);\s*$/, `
        globalThis.previewShipping = shipping => { state.shipping = shipping; updateDeliveryEstimates(); };
    })();`), context);
    const shipping = { district: 'Quận 1', province: 'Thành phố Hồ Chí Minh', address: 'Quận 1, Thành phố Hồ Chí Minh' };
    context.previewShipping(shipping);
    const backend = require('../public/js/shipping');
    const now = new Date();
    for (const method of ['standard', 'express']) {
        const estimate = backend.deliveryEstimate(shipping.address, method, now);
        const expected = `Dự kiến ${backend.formatDeliveryRange(estimate.from, estimate.to)} (${backend.formatDeliveryDays(estimate.minDays, estimate.maxDays)})`;
        assert.equal(elements.get(`${method}Estimate`).textContent, expected);
    }
    assert.match(elements.get('expressEstimate').textContent, /\(1 ngày\)/);
    const previousEstimate = elements.get('standardEstimate').textContent;
    context.previewShipping({ district: 'Quận Hoàn Kiếm', province: 'Thành phố Hà Nội', address: 'Quận Hoàn Kiếm, Thành phố Hà Nội' });
    assert.notEqual(elements.get('standardEstimate').textContent, previousEstimate);
    assert.match(elements.get('standardEstimate').textContent, /\(4-7 ngày\)/);
    assert.match(elements.get('routeEstimate').innerHTML, /Hà Nội/);
});

function customerServiceFormFixture() {
    const elements = new Map();
    const notices = [];
    const requests = [];
    const document = {
        addEventListener() {},
        getElementById(id) {
            if (!elements.has(id)) elements.set(id, { value: '', files: [], hidden: true, dataset: {}, innerHTML: '', focus() { this.focused = true; } });
            return elements.get(id);
        }
    };
    const html = fs.readFileSync(path.join(root, 'views/order-detail.html'), 'utf8');
    const source = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)]
        .map(match => match[1]).find(script => script.includes('function toggleServiceForm'));
    const context = vm.createContext({ document, window: {}, FormData: class {
        constructor() { this.entries = []; }
        append(key, value) { this.entries.push([key, value]); }
    }, fetch: async (url, options) => {
        requests.push({ url, entries: options.body.entries });
        return { ok: true, async json() { return { success: true }; } };
    } });
    vm.runInContext(source, context);
    context.captureNotice = (message, type) => notices.push({ message, type });
    vm.runInContext('globalThis.escapeHtml = escapeAttribute; showToast = captureNotice; loadOrder = () => {};', context);
    return { notices, requests, el: id => document.getElementById(id), run: source => vm.runInContext(source, context) };
}

test('customer service forms offer distinct reasons for returns and warranty and require written details', () => {
    const form = customerServiceFormFixture();
    form.run("toggleServiceForm(5, 'return')");
    const returnMarkup = form.el('serviceForm-5').innerHTML;
    assert.match(returnMarkup, /<select id="serviceReason-5" required>/);
    assert.match(returnMarkup, /Giao sai sản phẩm hoặc phiên bản/);
    assert.match(returnMarkup, /Lý do khác/);
    assert.match(returnMarkup, /<textarea[^>]*required>/);
    assert.match(returnMarkup, /Chi tiết lý do muốn đổi trả/);
    assert.doesNotMatch(returnMarkup, /<input id="serviceReason/);
    form.run("toggleServiceForm(5, 'warranty')");
    assert.match(form.el('serviceForm-5').innerHTML, /Lỗi pin hoặc sạc/);
    assert.match(form.el('serviceForm-5').innerHTML, /Chi tiết lỗi cần bảo hành/);
    assert.doesNotMatch(form.el('serviceForm-5').innerHTML, /Giao sai sản phẩm hoặc phiên bản/);
});

test('customer request submission blocks missing selections or details and sends the selected label with trimmed details', async () => {
    for (const type of ['return', 'warranty']) {
        const form = customerServiceFormFixture();
        form.run(`toggleServiceForm(5, '${type}')`);
        const reason = form.run(`serviceRequestReasons['${type}'][0]`);
        await form.run(`submitServiceRequest(5, '${type}')`);
        assert.equal(form.requests.length, 0);
        assert.match(form.notices.at(-1).message, /chọn lý do/);
        assert.equal(form.el('serviceReason-5').focused, true);
        form.el('serviceReason-5').value = reason;
        form.el('serviceDescription-5').value = '   ';
        await form.run(`submitServiceRequest(5, '${type}')`);
        assert.equal(form.requests.length, 0);
        assert.match(form.notices.at(-1).message, /nhập chi tiết/);
        assert.equal(form.el('serviceDescription-5').focused, true);
        form.el('serviceDescription-5').value = '  Máy không khởi động sau khi sạc đầy.  ';
        await form.run(`submitServiceRequest(5, '${type}')`);
        assert.equal(form.requests.length, 1);
        assert.equal(form.requests[0].url, '/api/service-requests');
        assert.deepEqual(Object.fromEntries(form.requests[0].entries), {
            order_item_id: '5', request_type: type, reason, description: 'Máy không khởi động sau khi sạc đầy.'
        });
    }
});

function serviceRequestFixture(options = {}) {
    const events = [];
    const jobs = [];
    const cleanedFiles = [];
    let request = {
        id: 71, user_id: 9, order_id: 52, order_item_id: 5, request_type: options.type || 'warranty',
        reason: 'Sản phẩm không hoạt động', description: 'Máy không khởi động.', status: 'submitted', admin_note: null,
        customer_name: 'Khách hàng', customer_email: 'customer@example.com', payment_code: 'ATS-52',
        product_name: 'Điện thoại', quantity: 1, ram: '8GB', storage: '128GB', color: 'Đen',
        resolved_at: null, ...options.request
    };
    let before;
    const connection = {
        async beginTransaction() { events.push('begin'); before = { ...request }; },
        async commit() { events.push('commit'); },
        async rollback() { events.push('rollback'); request = before; },
        release() { events.push('release'); },
        async query(sql, values) {
            if (sql.includes('FROM order_items oi JOIN orders')) {
                assert.deepEqual(plain(values), [5, 9]);
                return [options.notOwned ? [] : [{ id: 5, order_id: 52 }]];
            }
            if (sql.includes('INSERT INTO service_requests')) {
                if (options.duplicate) throw Object.assign(new Error('Duplicate'), { code: 'ER_DUP_ENTRY' });
                events.push('insert');
                [request.user_id, request.order_id, request.order_item_id, request.request_type, request.reason, request.description] = values;
                return [{ insertId: request.id }];
            }
            if (sql.includes('INSERT INTO service_request_images')) { events.push('images'); return [{}]; }
            if (sql.includes('FOR UPDATE')) return [options.missing ? [] : [{ ...request }]];
            if (sql.includes('UPDATE service_requests')) {
                events.push('update');
                [request.status, request.admin_note] = values;
                if (values[2]) request.resolved_at = '2026-11-27 10:00:00';
                return [{ affectedRows: 1 }];
            }
            if (sql.includes('FROM service_requests sr')) return [[{ ...request }]];
            throw new Error('Unexpected query: ' + sql);
        }
    };
    const pool = { async getConnection() { return connection; } };
    const overrides = {
        '../services/cloud-storage': {
            serviceRequestCloudinaryStorage: cloudStorageStub.productCloudinaryStorage,
            async destroyUploadedFiles(files) { cleanedFiles.push(files); }
        },
        '../services/background-jobs': { async enqueue(type, payload, settings) {
            events.push('enqueue');
            assert.equal(settings.connection, connection);
            if (options.failEnqueue) throw new Error('Queue insert failed');
            jobs.push({ type, payload: plain(payload) });
            return 'email-' + jobs.length;
        } }
    };
    const filename = path.join(root, 'src/routes/service-requests.js');
    return {
        events, jobs, cleanedFiles, get request() { return request; },
        route(method, routePath) { return loadRoute(filename, routePath, method, pool, overrides); },
        async create(body = {}, files = []) {
            const route = this.route('post', '/');
            const res = jsonResponse();
            await route.stack.at(-1).handle({ session: { user_id: 9 }, files, body: {
                order_item_id: 5, request_type: options.type || 'warranty', reason: '  Máy không hoạt động  ', description: 'Không bật được nguồn.', ...body
            } }, res);
            return res;
        },
        async update(body) {
            const route = this.route('put', '/admin/:id');
            const res = jsonResponse();
            await route.stack.at(-1).handle({ params: { id: '71' }, session: { user_id: 1, role: 'admin' }, body }, res);
            return res;
        }
    };
}

test('return and warranty submissions atomically queue store notifications with the saved request', async () => {
    for (const type of ['return', 'warranty']) {
        const fixture = serviceRequestFixture({ type });
        const res = await fixture.create({}, [{ path: 'https://res.cloudinary.com/demo/image.jpg' }]);
        assert.equal(res.statusCode, 201);
        assert.equal(res.body.email_queued, true);
        assert.equal(res.body.email_job_id, 'email-1');
        assert.deepEqual(fixture.events, ['begin', 'insert', 'images', 'enqueue', 'commit', 'release']);
        assert.equal(fixture.jobs[0].type, 'service_request_created_email');
        assert.equal(fixture.jobs[0].payload.request.request_type, type);
        assert.equal(fixture.jobs[0].payload.request.customer_email, 'customer@example.com');
        assert.equal(fixture.jobs[0].payload.request.reason, 'Máy không hoạt động');
        assert.equal(fixture.cleanedFiles.length, 0);
    }
});

test('invalid, duplicate and unowned service requests never queue mail; queue failures roll back uploaded requests', async () => {
    for (const [options, body, status] of [
        [{}, { reason: '' }, 400], [{}, { description: '   ' }, 400], [{}, { description: null }, 400],
        [{ notOwned: true }, {}, 404], [{ duplicate: true }, {}, 409], [{ failEnqueue: true }, {}, 500]
    ]) {
        const fixture = serviceRequestFixture(options);
        const files = [{ path: 'https://res.cloudinary.com/demo/evidence.jpg' }];
        const res = await fixture.create(body, files);
        assert.equal(res.statusCode, status);
        assert.equal(fixture.jobs.length, 0);
        assert.equal(fixture.cleanedFiles.length, 1);
        assert.ok(!fixture.events.includes('commit'));
        if (options.failEnqueue) {
            assert.deepEqual(fixture.events, ['begin', 'insert', 'images', 'enqueue', 'rollback', 'release']);
            assert.doesNotMatch(res.body.error, /Queue insert failed/);
        }
    }
});

test('every service-request transition and note edit queues the customer snapshot; unchanged saves do not', async () => {
    for (const type of ['return', 'warranty']) {
        for (const [currentStatus, nextStatus] of [
            ['submitted', 'reviewing'], ['reviewing', 'approved'], ['reviewing', 'rejected'], ['approved', 'resolved'],
            ['reviewing', 'reviewing']
        ]) {
            const fixture = serviceRequestFixture({ type, request: { status: currentStatus } });
            const res = await fixture.update({ status: nextStatus, admin_note: '  Vui lòng mang sản phẩm đến cửa hàng.\nCảm ơn bạn!  ' });
            assert.equal(res.statusCode, 200);
            assert.equal(res.body.email_queued, true);
            assert.deepEqual(fixture.events, ['begin', 'update', 'enqueue', 'commit', 'release']);
            assert.equal(fixture.jobs[0].type, 'service_request_update_email');
            assert.equal(fixture.jobs[0].payload.request.status, nextStatus);
            assert.equal(fixture.jobs[0].payload.request.admin_note, 'Vui lòng mang sản phẩm đến cửa hàng.\nCảm ơn bạn!');
            if (currentStatus !== nextStatus && ['rejected', 'resolved'].includes(nextStatus)) assert.ok(fixture.request.resolved_at);
        }
    }
    const unchanged = serviceRequestFixture({ request: { status: 'reviewing', admin_note: 'Đã liên hệ.' } });
    const res = await unchanged.update({ status: 'reviewing', admin_note: '  Đã liên hệ.  ' });
    assert.equal(res.body.email_queued, false);
    assert.deepEqual(unchanged.events, ['begin', 'commit', 'release']);
    assert.equal(unchanged.jobs.length, 0);
});

test('completed return and warranty requests reject status changes, note changes and repeated saves without sending mail', async () => {
    for (const type of ['return', 'warranty']) {
        for (const body of [
            { status: 'resolved', admin_note: 'Phản hồi mới' },
            { status: 'reviewing', admin_note: 'Mở lại yêu cầu' },
            { status: 'resolved', admin_note: 'Đã xử lý xong.' }
        ]) {
            const fixture = serviceRequestFixture({ type, request: {
                status: 'resolved', admin_note: 'Đã xử lý xong.', resolved_at: '2026-11-25 10:00:00'
            } });
            const res = await fixture.update(body);
            assert.equal(res.statusCode, 409);
            assert.match(res.body.error, /đã hoàn tất/);
            assert.equal(fixture.request.status, 'resolved');
            assert.equal(fixture.request.admin_note, 'Đã xử lý xong.');
            assert.equal(fixture.request.resolved_at, '2026-11-25 10:00:00');
            assert.equal(fixture.jobs.length, 0);
            assert.deepEqual(fixture.events, ['begin', 'rollback', 'release']);
        }
    }
});

test('invalid or unauthorized admin updates never notify customers, and email queue failures undo the update', async () => {
    for (const body of [
        { status: 'resolved' }, { status: 'unknown' }, { status: 'reviewing', admin_note: '<script>' },
        { status: 'reviewing', admin_note: 'x'.repeat(1001) }, { status: 'reviewing', admin_note: {} }
    ]) {
        const fixture = serviceRequestFixture();
        assert.equal((await fixture.update(body)).statusCode, 400);
        assert.equal(fixture.jobs.length, 0);
        assert.ok(!fixture.events.includes('commit'));
    }
    const missing = serviceRequestFixture({ missing: true });
    assert.equal((await missing.update({ status: 'reviewing' })).statusCode, 404);
    const denied = serviceRequestFixture();
    const response = jsonResponse();
    denied.route('put', '/admin/:id').stack[0].handle({ session: { user_id: 9, role: 'customer' }, method: 'PUT' }, response, () => assert.fail('Customer cannot update requests'));
    assert.equal(response.statusCode, 401);
    const failed = serviceRequestFixture({ failEnqueue: true });
    assert.equal((await failed.update({ status: 'reviewing', admin_note: 'Đang kiểm tra.' })).statusCode, 500);
    assert.equal(failed.request.status, 'submitted');
    assert.equal(failed.jobs.length, 0);
    assert.deepEqual(failed.events, ['begin', 'update', 'enqueue', 'rollback', 'release']);
});

test('service-request workers route saved snapshots to the store or customer', async () => {
    const handlers = new Map();
    const sent = [];
    const context = vm.createContext({ process: { env: {} }, require(name) {
        if (name === '../config/database') return {};
        if (name === './job-queue') return { register(type, handler) { handlers.set(type, handler); } };
        if (name === '../config/mail') return { async sendServiceRequestEmail(request, audience) { sent.push({ request, audience }); } };
        throw new Error('Unexpected import: ' + name);
    }, module: { exports: {} } });
    vm.runInContext(fs.readFileSync(path.join(root, 'src/services/background-jobs.js'), 'utf8'), context);
    const request = { id: 71, status: 'reviewing', admin_note: 'Ghi chú tại thời điểm cập nhật.' };
    await handlers.get('service_request_created_email')({ request });
    await handlers.get('service_request_update_email')({ request });
    assert.deepEqual(sent, [{ request, audience: 'store' }, { request, audience: 'customer' }]);
});

test('return and warranty emails reach the right mailbox with safe details, status and customer notes', async () => {
    const messages = [];
    const env = { SMTP_USER: 'sender@example.com', SMTP_PASS: 'test-password', SMTP_FROM: 'store@example.com',
        CONTACT_EMAIL: 'support@example.com', ORDER_NOTIFICATION_EMAIL: 'orders@example.com', SITE_NAME: 'AnhTraiStore', SITE_URL: 'https://store.example/' };
    const context = vm.createContext({ module: { exports: {} }, console: { log() {}, error() {} }, process: { env }, require(name) {
        assert.equal(name, 'nodemailer');
        return { createTransport() { return { async sendMail(options) { messages.push(options); return {}; } }; } };
    } });
    vm.runInContext(fs.readFileSync(path.join(root, 'src/config/mail.js'), 'utf8'), context);
    const request = { id: 71, order_id: 52, payment_code: 'ATS-52', customer_name: 'Khách <An>', customer_email: 'customer@example.com',
        product_name: 'Phone & tablet', quantity: 1, reason: 'Không lên nguồn', description: 'Lỗi <màn hình>', status: 'reviewing', admin_note: 'Đã nhận máy.\nChờ kiểm tra & phản hồi.' };
    for (const type of ['return', 'warranty']) {
        for (const audience of ['store', 'customer']) {
            await context.module.exports.sendServiceRequestEmail({ ...request, request_type: type }, audience);
            const email = messages.at(-1);
            assert.equal(email.from, '"AnhTraiStore" <store@example.com>');
            assert.equal(email.to, audience === 'store' ? 'support@example.com' : 'customer@example.com');
            assert.equal(email.replyTo, audience === 'store' ? 'customer@example.com' : 'support@example.com');
            assert.match(email.subject, type === 'return' ? /đổi trả #71/ : /bảo hành #71/);
            assert.match(email.html, /Khách &lt;An&gt;/);
            assert.match(email.html, /Phone &amp; tablet/);
            assert.match(email.html, /Lỗi &lt;màn hình&gt;/);
            assert.match(email.text, /ATS-52/);
            assert.match(email.text, /Đang xem xét/);
            assert.ok(email.text.includes(request.admin_note));
            assert.ok(email.html.includes(audience === 'store' ? 'https://store.example/admin/service-requests' : 'https://store.example/order/52'));
        }
    }
    delete env.CONTACT_EMAIL;
    await context.module.exports.sendServiceRequestEmail(request, 'store');
    assert.equal(messages.at(-1).to, 'orders@example.com');
    delete env.ORDER_NOTIFICATION_EMAIL;
    await context.module.exports.sendServiceRequestEmail(request, 'store');
    assert.equal(messages.at(-1).to, 'sender@example.com');
});

test('banner API normalizes numeric positions and localhost links', async () => {
    const pool = { async query() { return [[{
        id: 1, position: '0', link: 'http://localhost:3000/product/53', image_url: '/banner.jpg'
    }]]; } };
    const route = loadRoute(path.join(root, 'src', 'routes', 'api.js'), '/banners/active', 'get', pool);
    const res = jsonResponse();
    await route.stack[0].handle({ session: {} }, res);
    assert.equal(res.body.banners[0].position, 'hero');
    assert.equal(res.body.banners[0].link, '/product/53');
});

test('main banner supports ten Cloudinary images and rotates every two seconds without cropping', async () => {
    let insertedValues;
    const connection = {
        async beginTransaction() {}, async commit() {}, async rollback() {}, release() {},
        async query(sql, params) {
            if (sql.startsWith('SELECT image_url FROM banners')) return [[{ image_url: '/uploads/banners/old.jpg' }]];
            if (sql.startsWith('DELETE FROM banners')) return [{ affectedRows: 1 }];
            if (sql.startsWith('INSERT INTO banners')) {
                insertedValues = params[0];
                return [{ affectedRows: insertedValues.length }];
            }
            throw new Error('Unexpected query: ' + sql);
        }
    };
    const pool = { async getConnection() { return connection; } };
    const route = loadRoute(path.join(root, 'src', 'routes', 'admin.js'), '/banners/hero-set', 'put', pool);
    const res = jsonResponse();
    const urls = Array.from({ length: 10 }, (_, index) => `https://res.cloudinary.com/demo/image/upload/v1/banner-${index}.jpg`);
    await route.stack[1].handle({ body: {
        image_urls: urls, title: 'Khuyến mãi', subtitle: 'Banner', link: '/products', is_active: true
    } }, res);
    assert.equal(res.body.count, 10);
    assert.equal(insertedValues.length, 10);
    assert.deepEqual(plain(insertedValues.map(row => row[6])), [0,1,2,3,4,5,6,7,8,9]);

    const home = fs.readFileSync(path.join(root, 'views', 'index.html'), 'utf8');
    const admin = fs.readFileSync(path.join(root, 'views', 'admin', 'banners.html'), 'utf8');
    assert.match(home, /setInterval\([\s\S]*?,\s*2000\)/);
    assert.match(home, /\.filter\([\s\S]*?position[\s\S]*?\)\.slice\(0, 10\)/);
    assert.match(fs.readFileSync(path.join(root, 'public', 'css', 'pages', 'index.css'), 'utf8'), /object-fit:\s*contain/);
    assert.match(home, /id="homeHeroControls"[^>]*aria-label="Chọn banner"/);
    assert.match(home, /dot\.className = 'home-hero-dot'/);
    assert.match(home, /dot\.addEventListener\('click', \(\) => renderHomeBannerSlide\(slideIndex\)\)/);
    assert.match(home, /link\.href = !banner\.link[\s\S]*?'\/products'/);
    assert.doesNotMatch(home, /controls\.innerHTML\s*=/);
    assert.match(admin, /id="imageInput"[^>]*accept="image\/\*"/);
});

test('main banner copy stays compact and admin orders has no online-only status filter', () => {
    const home = fs.readFileSync(path.join(root, 'views', 'index.html'), 'utf8');
    const homeCss = fs.readFileSync(path.join(root, 'public', 'css', 'pages', 'index.css'), 'utf8');
    const orders = fs.readFileSync(path.join(root, 'views', 'admin', 'orders.html'), 'utf8');
    assert.match(homeCss, /\.banner-title\s*\{[\s\S]*?font-size:\s*2rem;/);
    assert.match(homeCss, /\.banner-title span\s*\{[^}]*font-size:\s*1rem;/);
    assert.match(homeCss, /\.btn-banner\s*\{[\s\S]*?padding:\s*10px 18px;[\s\S]*?font-size:\s*0\.82rem;/);
    assert.match(homeCss, /\.main-banner\s*\{[\s\S]*?align-items:\s*flex-start;[\s\S]*?justify-content:\s*flex-end;/);
    assert.match(home, /class="home-hero-title"/);
    assert.doesNotMatch(orders, /online_paid|>\s*✅ Online\s*</);
});

test('customer account pages use the shared flat light page header', () => {
    for (const name of ['orders.html', 'checkout.html', 'profile.html']) {
        const page = fs.readFileSync(path.join(root, 'views', name), 'utf8');
        const cssName = name.replace(/\.html$/, '.css');
        const css = fs.readFileSync(path.join(root, 'public', 'css', 'pages', cssName), 'utf8');
        assert.match(page, new RegExp(`/css/pages/${cssName.replace('.', '\\.')}`));
        assert.match(css, /\.page-header\s*\{[^}]*background:\s*var\(--white\)/s);
        assert.match(css, /\.page-title h1\s*\{[^}]*color:\s*var\(--dark\)/s);
        assert.match(css, /\.page-header\s*\{[^}]*padding:\s*20px 0/s);
        assert.doesNotMatch(css, /\.page-header \{ padding: 32px 0; \}/);
        assert.doesNotMatch(css, /\.page-header\s*\{[^}]*#0f172a/s);
    }
});

test('policy, contact, wishlist and compare pages use the supplied reference layouts', () => {
    const policy = fs.readFileSync(path.join(root, 'views', 'policy.html'), 'utf8');
    const contact = fs.readFileSync(path.join(root, 'views', 'contact.html'), 'utf8');
    const wishlist = fs.readFileSync(path.join(root, 'views', 'wishlist.html'), 'utf8');
    const compare = fs.readFileSync(path.join(root, 'views', 'compare.html'), 'utf8');
    assert.match(policy, /id="security"/);
    assert.match(policy, /id="terms"/);
    assert.match(contact, /class="contact-faq"/);
    assert.match(contact, /subject: formData\.get\('subject'\)/);
    assert.match(wishlist, /class="wishlist-toolbar"/);
    assert.match(wishlist, /function buyWishlistNow/);
    assert.match(compare, /compare-add-product/);
    assert.match(compare, /compare-conclusion/);
    assert.match(compare, /function recommendComparedProduct/);
    assert.match(compare, /\/api\/chat\/ai\/compare/);
    assert.doesNotMatch(compare, /class="btn-compare-detail"/);
});

test('contact submissions email the primary mailbox with reply-to support', () => {
    const api = fs.readFileSync(path.join(root, 'src', 'routes', 'api.js'), 'utf8');
    const mail = fs.readFileSync(path.join(root, 'src', 'config', 'mail.js'), 'utf8');
    assert.match(api, /process\.env\.CONTACT_EMAIL \|\| 'adminanhtrai@gmail\.com'/);
    assert.match(api, /replyTo: email/);
    assert.match(mail, /replyTo: options\.replyTo \|\| undefined/);
});

test('new orders enqueue independent customer and admin emails from the configured store mailbox', () => {
    const orders = fs.readFileSync(path.join(root, 'src', 'routes', 'orders.js'), 'utf8');
    const jobs = fs.readFileSync(path.join(root, 'src', 'services', 'background-jobs.js'), 'utf8');
    const mail = fs.readFileSync(path.join(root, 'src', 'config', 'mail.js'), 'utf8');
    assert.match(orders, /queue\.enqueue\('order_email', \{ orderId, userId \}, options\)/);
    assert.match(orders, /queue\.enqueue\('admin_order_email', \{ orderId, userId \}, options\)/);
    assert.match(orders, /sendConfirmationEmail\(orderId, userId, connection\)/);
    assert.match(jobs, /queue\.register\('admin_order_email'/);
    assert.match(jobs, /sendAdminOrderNotification/);
    assert.match(mail, /ORDER_NOTIFICATION_EMAIL \|\| process\.env\.CONTACT_EMAIL \|\| 'adminanhtrai@gmail\.com'/);
    assert.match(mail, /replyTo: process\.env\.ORDER_NOTIFICATION_EMAIL/);
    assert.match(mail, /SMTP_FROM \|\| process\.env\.SMTP_USER/);
});

function shippingUpdateFixture({ failEnqueue = false, order: overrides = {}, items = [] } = {}) {
    const order = {
        id: 52, user_id: 9, payment_code: 'ATS-52', status: 'confirmed', payment_method: 'cod',
        tracking_carrier: null, tracking_number: null, ...overrides
    };
    const events = [];
    const jobs = [];
    const history = [];
    const connection = {
        async beginTransaction() { events.push('begin'); },
        async commit() { events.push('commit'); },
        async rollback() { events.push('rollback'); },
        release() { events.push('release'); },
        async query(sql, params) {
            if (sql.includes('SELECT * FROM orders')) return [[order]];
            if (sql.includes('FROM order_items')) return [items];
            if (sql.includes('UPDATE orders')) { events.push('update'); return [{ affectedRows: 1 }]; }
            if (sql.includes('INSERT INTO order_status_history')) { history.push(plain(params)); return [{ insertId: 1 }]; }
            if (sql.includes('FROM users WHERE id = ?')) {
                assert.deepEqual(plain(params), [order.user_id]);
                return [[{ id: 9, full_name: 'Khách hàng', email: 'customer@example.com' }]];
            }
            if (sql.includes('INSERT INTO background_jobs')) {
                events.push('enqueue');
                if (failEnqueue) throw new Error('Queue insert failed');
                jobs.push({ type: params[1], payload: JSON.parse(params[2]) });
                return [{ affectedRows: 1 }];
            }
            throw new Error('Unexpected shipping update query: ' + sql);
        }
    };
    const route = loadRoute(path.join(root, 'src', 'routes', 'admin.js'), '/orders/:id/status', 'put', {
        async getConnection() { return connection; }
    }, { '../services/background-jobs': require('../src/services/background-jobs') });
    return {
        events, jobs, history,
        async update(body) {
            const res = jsonResponse();
            await route.stack.at(-1).handle({ params: { id: '52' }, session: { user_id: 1 }, body }, res);
            return res;
        }
    };
}

test('shipping updates atomically enqueue the customer email with the saved carrier, tracking and note', async () => {
    const fixture = shippingUpdateFixture();
    const res = await fixture.update({
        status: 'shipping', tracking_carrier: '  J&T Express  ', tracking_number: '  TRACK-52  ',
        status_note: '  Vui lòng nghe máy.\nKiểm tra hàng khi nhận.  '
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.email_queued, true);
    assert.deepEqual(fixture.events, ['begin', 'update', 'enqueue', 'commit', 'release']);
    assert.deepEqual(fixture.jobs, [{
        type: 'shipping_update_email', payload: {
            order: { id: 52, payment_code: 'ATS-52', status: 'shipping', tracking_carrier: 'J&T Express', tracking_number: 'TRACK-52' },
            user: { id: 9, full_name: 'Khách hàng', email: 'customer@example.com' },
            note: 'Vui lòng nghe máy.\nKiểm tra hàng khi nhận.'
        }
    }]);
    assert.deepEqual(fixture.history, [[52, 'shipping', 'Vui lòng nghe máy.\nKiểm tra hàng khi nhận.', 1]]);
});

test('tracking edits and note-only updates notify the customer without requiring a status change', async () => {
    for (const body of [
        { status: 'confirmed', tracking_carrier: 'GHN', tracking_number: 'NEW-52' },
        { status: 'confirmed', status_note: 'Giao hàng sau 17 giờ.' }
    ]) {
        const fixture = shippingUpdateFixture();
        const res = await fixture.update(body);
        assert.equal(res.statusCode, 200);
        assert.equal(res.body.email_queued, true);
        assert.equal(fixture.jobs.length, 1);
        assert.equal(fixture.jobs[0].payload.note, body.status_note || '');
        if (body.status_note) assert.deepEqual(fixture.history, [[52, 'confirmed', body.status_note, 1]]);
    }
});

test('unchanged shipping details do not enqueue another email', async () => {
    const fixture = shippingUpdateFixture({ order: { status: 'shipping', tracking_carrier: 'GHN', tracking_number: 'TRACK-52' } });
    const res = await fixture.update({ status: 'shipping', tracking_carrier: 'GHN', tracking_number: 'TRACK-52', status_note: '  ' });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.email_queued, false);
    assert.equal(fixture.jobs.length, 0);
    assert.equal(fixture.history.length, 0);
});

test('adding a note to a cancelled order does not restore stock or coupon usage again', async () => {
    const fixture = shippingUpdateFixture({
        order: { status: 'cancelled', coupon_code: 'USED' },
        items: [{ product_id: 7, variant_id: 2, quantity: 1, name: 'Phone' }]
    });
    const res = await fixture.update({ status: 'cancelled', status_note: 'Đã ghi nhận yêu cầu hủy của bạn.' });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.email_queued, true);
    assert.deepEqual(fixture.events, ['begin', 'update', 'enqueue', 'commit', 'release']);
});

test('invalid shipping details never enqueue mail and queue failures roll back the order update', async () => {
    const invalid = shippingUpdateFixture();
    assert.equal((await invalid.update({ status: 'shipping', tracking_carrier: 'GHN', tracking_number: 'DEMO-52' })).statusCode, 400);
    assert.equal(invalid.jobs.length, 0);
    assert.ok(invalid.events.includes('rollback'));
    assert.ok(!invalid.events.includes('commit'));

    const failed = shippingUpdateFixture({ failEnqueue: true });
    const res = await failed.update({ status: 'shipping', tracking_carrier: 'GHN', tracking_number: 'TRACK-52' });
    assert.equal(res.statusCode, 500);
    assert.deepEqual(failed.events, ['begin', 'update', 'enqueue', 'rollback', 'release']);
    assert.equal(failed.jobs.length, 0);
    assert.doesNotMatch(res.body.error, /Queue insert failed/);
});

test('shipping notification email uses the store sender and includes safe HTML and complete plain text', async () => {
    let sent;
    const filename = path.join(root, 'src', 'config', 'mail.js');
    const context = vm.createContext({
        module: { exports: {} }, console: { log() {}, error() {} },
        process: { env: {
            SMTP_USER: 'admin@example.com', SMTP_PASS: 'test-password', SMTP_FROM: 'store@example.com',
            ORDER_NOTIFICATION_EMAIL: 'admin@example.com', SITE_NAME: 'AnhTraiStore', SITE_URL: 'https://store.example/'
        } },
        require(name) {
            assert.equal(name, 'nodemailer');
            return { createTransport() { return { async sendMail(options) { sent = options; return {}; } }; } };
        }
    });
    vm.runInContext(fs.readFileSync(filename, 'utf8'), context);
    const order = { id: 52, payment_code: 'ATS-52', status: 'shipping', tracking_carrier: 'J&T Express', tracking_number: 'TRACK-52' };
    const user = { full_name: 'Khách <An>', email: 'customer@example.com' };
    const note = 'Gọi trước 15 phút & chờ xác nhận.\nKhông giao cho <người khác>.';
    await context.module.exports.sendShippingUpdateEmail(order, user, note);
    assert.equal(sent.from, '"AnhTraiStore" <store@example.com>');
    assert.equal(sent.to, user.email);
    assert.equal(sent.replyTo, 'admin@example.com');
    assert.match(sent.subject, /ATS-52/);
    assert.match(sent.html, /J&amp;T Express/);
    assert.match(sent.html, /Khách &lt;An&gt;/);
    assert.match(sent.html, /&lt;người khác&gt;/);
    assert.doesNotMatch(sent.html, /<người khác>/);
    assert.ok(sent.text.includes(note));
    assert.match(sent.text, /Đang giao hàng/);
    assert.match(sent.text, /TRACK-52/);
    assert.match(sent.text, /https:\/\/store.example\/order\/52/);

    await context.module.exports.sendShippingUpdateEmail({ id: 52, status: 'confirmed' }, user);
    assert.match(sent.subject, /#52/);
    assert.match(sent.text, /Chưa cập nhật/);
    assert.doesNotMatch(sent.html, /Ghi chú từ cửa hàng|undefined|null/);
});

test('profile dashboard renders live account summary and recent orders', () => {
    const profile = fs.readFileSync(path.join(root, 'views', 'profile.html'), 'utf8');
    const authRoute = fs.readFileSync(path.join(root, 'src', 'routes', 'auth.js'), 'utf8');
    const profileCss = fs.readFileSync(path.join(root, 'public', 'css', 'pages', 'profile.css'), 'utf8');
    assert.match(profile, /\/api\/auth\/profile-summary/);
    assert.match(profile, /id="recentOrders"/);
    assert.match(profile, /data-notification="orders"/);
    assert.match(authRoute, /router\.get\('\/profile-summary'/);
    assert.match(authRoute, /total_wishlist/);
    assert.match(profileCss, /grid-template-columns:\s*250px minmax\(0, 1fr\) 390px/);
});

test('category and brand status remains internal and is hidden from admin pages', async () => {
    for (const entity of ['categories', 'brands']) {
        let updateParams;
        const pool = { async query(sql, params) {
            if (sql.includes('WHERE slug = ? AND id != ?')) return [[]];
            if (sql.startsWith(`UPDATE ${entity} SET`)) {
                updateParams = params;
                return [{ affectedRows: 1 }];
            }
            throw new Error('Unexpected query: ' + sql);
        } };
        const route = loadRoute(path.join(root, 'src', 'routes', 'api.js'), `/${entity}/:id`, 'put', pool);
        const res = jsonResponse();
        await route.stack[1].handle({
            params: { id: '5' },
            body: { name: 'Tên kiểm tra', slug: 'ten-kiem-tra', is_active: 0 },
            session: { user_id: 1, role: 'admin' }
        }, res);
        assert.equal(res.statusCode, 200);
        assert.equal(updateParams[entity === 'categories' ? 3 : 2], 0);

        const page = fs.readFileSync(path.join(root, 'views', 'admin', `${entity}.html`), 'utf8');
        assert.doesNotMatch(page, /<th>Trạng thái<\/th>/);
        assert.doesNotMatch(page, /entity-status-control|Active"|toggle(?:Category|Brand)Status/);
        assert.match(page, /Number\(current(?:Category|Brand)\.is_active\) === 0 \? 0 : 1/);
    }
});

test('admin destructive actions use the shared website confirmation dialog', () => {
    const adminUi = fs.readFileSync(path.join(root, 'public', 'js', 'admin-ui.js'), 'utf8');
    assert.match(adminUi, /function adminConfirm\(options\)/);
    assert.match(adminUi, /role', 'alertdialog'/);
    assert.match(adminUi, /window\.showConfirm/);

    for (const name of fs.readdirSync(path.join(root, 'views', 'admin'))) {
        if (!name.endsWith('.html')) continue;
        const page = fs.readFileSync(path.join(root, 'views', 'admin', name), 'utf8');
        assert.doesNotMatch(page, /\bconfirm\(/, `${name} still uses the browser confirm dialog`);
        assert.doesNotMatch(page, /function showConfirm\(/, `${name} still duplicates the confirmation dialog`);
    }

    const orders = fs.readFileSync(path.join(root, 'views', 'admin', 'orders.html'), 'utf8');
    assert.match(orders, /newStatus === 'cancelled'[\s\S]*await adminConfirm/);
});

test('admin product creation accepts uploaded images and commits valid numeric data', async () => {
    let committed = false;
    let insertedProduct;
    let insertedGallery;
    const connection = {
        async beginTransaction() {},
        async commit() { committed = true; },
        async rollback() {},
        release() {},
        async query(sql, params) {
            if (sql.startsWith('INSERT INTO products')) {
                insertedProduct = params;
                return [{ insertId: 99 }];
            }
            if (sql.startsWith('INSERT INTO product_images')) {
                insertedGallery = params[0];
                return [{ affectedRows: 2 }];
            }
            if (sql.startsWith('INSERT INTO inventory_movements')) return [{ insertId: 1 }];
            throw new Error('Unexpected connection query: ' + sql);
        }
    };
    const pool = {
        async query(sql) {
            if (sql.includes('WHERE slug =')) return [[]];
            if (sql.includes('FROM brands') || sql.includes('FROM categories')) return [[{ id: 1 }]];
            throw new Error('Unexpected pool query: ' + sql);
        },
        async getConnection() { return connection; }
    };
    const route = loadRoute(path.join(root, 'src', 'routes', 'admin.js'), '/products', 'post', pool);
    const req = {
        session: { user_id: 7, role: 'admin' },
        body: {
            name: 'Phone mới', brand_id: '1', category_id: '1', price: '900000', old_price: '1000000',
            discount_percent: '10', description: '', ram: '8GB', storage: '128GB', stock: '4',
            is_featured: 'false', primaryImageIndex: '1'
        },
        files: [
            {
                filename: 'anhtraisstore/products/front',
                path: 'https://res.cloudinary.com/demo/image/upload/v1/anhtraisstore/products/front.png',
                cloudinaryPublicId: 'anhtraisstore/products/front'
            },
            {
                filename: 'anhtraisstore/products/back',
                path: 'https://res.cloudinary.com/demo/image/upload/v1/anhtraisstore/products/back.webp',
                cloudinaryPublicId: 'anhtraisstore/products/back'
            }
        ]
    };
    const res = jsonResponse();
    await route.stack[2].handle(req, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.id, 99);
    assert.equal(committed, true);
    assert.equal(insertedProduct[8], 'https://res.cloudinary.com/demo/image/upload/v1/anhtraisstore/products/back.webp');
    assert.equal(insertedProduct[12], 0);
    assert.deepEqual(plain(insertedGallery), [
        [99, 'https://res.cloudinary.com/demo/image/upload/v1/anhtraisstore/products/front.png', null, 0, 1],
        [99, 'https://res.cloudinary.com/demo/image/upload/v1/anhtraisstore/products/back.webp', null, 1, 2]
    ]);
});

test('Cloudinary product URLs retain their folder public ID', () => {
    const { publicIdFromCloudinaryUrl } = require('../src/services/cloud-storage');
    assert.equal(
        publicIdFromCloudinaryUrl('https://res.cloudinary.com/demo/image/upload/v1789000000/anhtraisstore/products/phone-front.webp'),
        'anhtraisstore/products/phone-front'
    );
    assert.equal(publicIdFromCloudinaryUrl('/assets/images/products/phone.jpg'), null);
    assert.equal(publicIdFromCloudinaryUrl('https://example.com/phone.jpg'), null);
});

test('admin order list includes product names and passes detail items to the modal', async () => {
    let selectedSql = '';
    const pool = {
        async query(sql) {
            selectedSql = sql;
            return [[{ id: 29, items: 'Điện thoại A ×2, Tai nghe B ×1' }]];
        }
    };
    const route = loadRoute(path.join(root, 'src', 'routes', 'admin.js'), '/orders/list', 'get', pool);
    const res = jsonResponse();
    await route.stack[1].handle({ query: {}, session: { user_id: 1, role: 'admin' } }, res);

    assert.match(selectedSql, /GROUP_CONCAT\(CONCAT\(p\.name/);
    assert.equal(res.body.orders[0].items, 'Điện thoại A ×2, Tai nghe B ×1');

    const page = fs.readFileSync(path.join(root, 'views', 'admin', 'orders.html'), 'utf8');
    assert.match(page, /showOrderModal\(data\.order, data\.items \|\| \[\]\)/);
    assert.match(page, /escapeHtml\(productSummary\)/);
    assert.match(page, /item\.product_name/);
});

test('API error handler does not expose internal error details', () => {
    const { errorHandler } = require('../src/middleware/error-handler');
    const res = jsonResponse();
    res.headersSent = false;
    const originalConsoleError = console.error;
    console.error = () => {};
    try {
        errorHandler(new Error('ER_BAD_FIELD_ERROR: secret_table.internal_column'), {}, res, () => {});
    } finally {
        console.error = originalConsoleError;
    }
    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.body, {
        success: false,
        error: 'Đã xảy ra lỗi trên máy chủ!',
        code: 'INTERNAL_ERROR'
    });
});

test('rate limiter returns 429 without exposing implementation details', async () => {
    const { createRateLimiter } = require('../src/middleware/rate-limit');
    const counters = new Map();
    const limiter = createRateLimiter({
        windowMs: 60000,
        max: 1,
        increment: async (_, key) => {
            const count = (counters.get(key) || 0) + 1;
            counters.set(key, count);
            return { count, resetAt: Date.now() + 60000 };
        }
    });
    const request = { ip: '127.0.0.99', socket: {} };
    const response = () => ({
        headers: {}, statusCode: 200,
        setHeader(name, value) { this.headers[name] = value; },
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; }
    });
    let nextCalls = 0;
    await limiter(request, response(), () => nextCalls++);
    const blocked = response();
    await limiter(request, blocked, () => nextCalls++);
    assert.equal(nextCalls, 1);
    assert.equal(blocked.statusCode, 429);
    assert.equal(typeof blocked.body.error, 'string');
});

test('separate rate limiters share a persistent bucket store', async () => {
    const { createRateLimiter } = require('../src/middleware/rate-limit');
    const buckets = new Map();
    const increment = async (_database, key) => {
        const count = (buckets.get(key) || 0) + 1;
        buckets.set(key, count);
        return { count, resetAt: Date.now() + 60000 };
    };
    const options = { windowMs: 60000, max: 1, namespace: 'shared-test', increment };
    const request = { ip: '127.0.0.100', socket: {} };
    const response = () => ({
        headers: {}, statusCode: 200,
        setHeader(name, value) { this.headers[name] = value; },
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; }
    });
    let firstNext = 0;
    await createRateLimiter(options)(request, response(), () => firstNext++);
    const second = response();
    let secondNext = 0;
    await createRateLimiter(options)(request, second, () => secondNext++);
    assert.equal(firstNext, 1);
    assert.equal(secondNext, 0);
    assert.equal(second.statusCode, 429);
});

test('MySQL session store writes, reads, touches and destroys sessions', async () => {
    const MySQLSessionStore = require('../src/services/mysql-session-store');
    const calls = [];
    const pool = {
        async query(sql, params) {
            calls.push({ sql, params });
            if (sql.startsWith('SELECT data FROM sessions')) {
                return [[{ data: JSON.stringify({ user_id: 12, cookie: { expires: '2027-01-01T00:00:00.000Z' } }) }]];
            }
            return [{ affectedRows: 1 }];
        }
    };
    const store = new MySQLSessionStore(pool);
    await new Promise((resolve, reject) => store.set('sid-test', { user_id: 12, cookie: { expires: '2027-01-01T00:00:00.000Z' } }, error => error ? reject(error) : resolve()));
    const stored = await new Promise((resolve, reject) => store.get('sid-test', (error, value) => error ? reject(error) : resolve(value)));
    await new Promise((resolve, reject) => store.touch('sid-test', { cookie: { expires: '2027-01-01T00:00:00.000Z' } }, error => error ? reject(error) : resolve()));
    await new Promise((resolve, reject) => store.destroy('sid-test', error => error ? reject(error) : resolve()));
    assert.equal(stored.user_id, 12);
    assert.match(calls[0].sql, /INSERT INTO sessions/);
    assert.match(calls[2].sql, /UPDATE sessions SET expires_at/);
    assert.match(calls[3].sql, /DELETE FROM sessions/);
});

test('image upload validation requires a matching safe extension and MIME type', () => {
    const { isAllowedImage } = require('../src/core/image-upload');
    assert.equal(isAllowedImage({ originalname: 'photo.jpg', mimetype: 'image/jpeg' }), true);
    assert.equal(isAllowedImage({ originalname: 'payload.html', mimetype: 'image/png' }), false);
    assert.equal(isAllowedImage({ originalname: 'payload.jpg.exe', mimetype: 'image/jpeg' }), false);
    assert.equal(isAllowedImage({ originalname: 'photo.png', mimetype: 'text/html' }), false);
});

test('AI product search queries only a bounded result set instead of loading the catalog into the prompt', async () => {
    const { executeStoreTool } = require('../src/services/store-ai');
    let capturedSql = '';
    let capturedParams = [];
    const db = {
        async query(sql, params) {
            capturedSql = sql;
            capturedParams = params;
            return [[{ id: 1, name: 'Phone A', price: 9000000, stock: 3 }]];
        }
    };
    const result = await executeStoreTool('search_products', {
        query: 'Phone', brand: null, min_price: null, max_price: 10000000,
        ram: null, storage: null, in_stock: true, sort: 'price_asc', limit: 99
    }, { db });
    assert.match(capturedSql, /LIMIT \?/);
    assert.doesNotMatch(capturedSql, /SELECT\s+\*/i);
    assert.equal(capturedParams.at(-1), 6);
    assert.equal(result.products.length, 1);
});

test('AI order lookup requires login and never accepts a model-provided user id', async () => {
    const { executeStoreTool } = require('../src/services/store-ai');
    let databaseCalled = false;
    const result = await executeStoreTool('get_order_status', {
        order_id: 5, payment_code: null, latest: false, user_id: 999
    }, { db: { async query() { databaseCalled = true; return [[]]; } } });
    assert.equal(result.requires_login, true);
    assert.equal(databaseCalled, false);
});

test('AI assistant calls a product function before answering and sends no catalog in its initial prompt', async () => {
    const { runStoreAssistant } = require('../src/services/store-ai');
    const requests = [];
    const requestAI = async body => {
        requests.push(body);
        if (requests.length === 1) {
            return { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{
                id: 'call_1', type: 'function', function: {
                    name: 'search_products',
                    arguments: JSON.stringify({ query: 'Samsung', brand: 'Samsung', min_price: null, max_price: 15000000, ram: null, storage: null, in_stock: true, sort: 'relevance', limit: 4 })
                }
            }] } }] };
        }
        return { choices: [{ message: { role: 'assistant', content: 'Samsung A phù hợp với ngân sách của bạn.' } }] };
    };
    const db = { async query() { return [[{ id: 7, name: 'Samsung A', price: 12000000, stock: 2 }]]; } };
    const result = await runStoreAssistant({ message: 'Tìm Samsung dưới 15 triệu', db, requestAI });
    assert.equal(requests.length, 2);
    assert.equal(requests[0].messages.length, 2);
    assert.equal(requests[0].messages[0].role, 'system');
    assert.equal(requests[0].messages[1].content, 'Tìm Samsung dưới 15 triệu');
    assert.equal(requests[0].tools[0].function.parameters.additionalProperties, false);
    assert.equal(requests[0].tools[0].function.strict, true);
    assert.equal(requests[0].max_completion_tokens, 1000);
    assert.equal(requests[0].model, process.env.OPENAI_MODEL || 'gpt-5.6-terra');
    const toolMessage = requests[1].messages.at(-1);
    assert.equal(toolMessage.role, 'tool');
    assert.equal(toolMessage.tool_call_id, 'call_1');
    assert.equal(JSON.parse(toolMessage.content).products[0].id, 7);
    assert.equal(result.products[0].id, 7);
    assert.deepEqual(result.tools_used, ['search_products']);
    assert.match(result.reply, /Samsung A/);
});

test('AI comparison uses authoritative database products and returns a conclusion', async () => {
    const { compareProductsWithAI } = require('../src/services/store-ai');
    const db = { async query(sql, params) {
        assert.match(sql, /FROM products p/);
        assert.deepEqual(params, [[2, 3]]);
        return [[
            { id: 2, name: 'Máy A', price: 10000000, stock: 5, ram: '8GB', storage: '256GB', brand_name: 'A' },
            { id: 3, name: 'Máy B', price: 12000000, stock: 8, ram: '12GB', storage: '512GB', brand_name: 'B' }
        ]];
    } };
    const result = await compareProductsWithAI({
        productIds: [2, 3], db,
        async requestAI(body) {
            assert.equal(body.messages[0].role, 'system');
            assert.match(body.messages[1].content, /Máy A/);
            assert.equal(body.max_completion_tokens, 350);
            return { choices: [{ message: { content: 'Máy B đáng chọn hơn nhờ RAM và bộ nhớ lớn.' } }] };
        }
    });
    assert.match(result.conclusion, /Máy B đáng chọn hơn/);
});

test('AI product thumbnails use the public product image route', () => {
    const { normalizeProductThumbnail, isStoreDataUnavailable } = require('../src/services/store-ai');
    assert.equal(normalizeProductThumbnail('product-123.jpg'), '/assets/images/products/product-123.jpg');
    assert.equal(normalizeProductThumbnail('/uploads/products/product-123.jpg'), '/uploads/products/product-123.jpg');
    assert.equal(normalizeProductThumbnail('https://cdn.example.com/product.jpg'), 'https://cdn.example.com/product.jpg');
    assert.equal(isStoreDataUnavailable({ code: 'ECONNREFUSED' }), true);
    assert.equal(isStoreDataUnavailable({ code: 'ER_PARSE_ERROR' }), false);
    assert.equal(isStoreDataUnavailable({ errors: [{ code: 'ETIMEDOUT' }] }), true);
});

async function withOpenAISettings(settings, callback) {
    const previous = Object.fromEntries(Object.keys(settings).map(name => [name, process.env[name]]));
    try {
        for (const [name, value] of Object.entries(settings)) {
            if (value == null) delete process.env[name];
            else process.env[name] = value;
        }
        return await callback();
    } finally {
        for (const [name, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    }
}

test('OpenAI client uses the configured base URL, bearer key and exact model ID', async () => {
    const { request } = require('../src/services/ai/openai-client');
    await withOpenAISettings({
        OPENAI_API_KEY: 'test-openai-key',
        OPENAI_BASE_URL: 'https://gateway.example/api/v1/',
        OPENAI_MODEL: 'provider/custom-gpt'
    }, async () => {
        let captured;
        const response = await request({ messages: [{ role: 'user', content: 'Xin chào' }] }, {
            async fetchImpl(url, options) {
                captured = { url, options };
                return { ok: true, json: async () => ({ choices: [{ message: { content: 'Chào bạn' } }] }) };
            }
        });
        assert.equal(captured.url, 'https://gateway.example/api/v1/chat/completions');
        assert.equal(captured.options.headers.Authorization, 'Bearer test-openai-key');
        assert.equal(JSON.parse(captured.options.body).model, 'provider/custom-gpt');
        assert.equal(captured.options.redirect, 'error');
        assert.equal(response.choices[0].message.content, 'Chào bạn');
    });
});

test('OpenAI client requires its own API key and never reuses the Gemini key', async () => {
    const { request } = require('../src/services/ai/openai-client');
    await withOpenAISettings({ OPENAI_API_KEY: null, GEMINI_API_KEY: 'gemini-only-key' }, async () => {
        await assert.rejects(request({}, {
            fetchImpl() { throw new Error('A request must not be sent without an OpenAI key'); }
        }), { code: 'AI_NOT_CONFIGURED' });
    });
});

test('OpenAI client uses official defaults and hides provider error details', async () => {
    const { request } = require('../src/services/ai/openai-client');
    await withOpenAISettings({ OPENAI_API_KEY: 'test-key', OPENAI_BASE_URL: null, OPENAI_MODEL: null }, async () => {
        await assert.rejects(request({}, {
            async fetchImpl(url, options) {
                assert.equal(url, 'https://api.openai.com/v1/chat/completions');
                assert.equal(JSON.parse(options.body).model, 'gpt-5.6-terra');
                return { ok: false, status: 401, json: async () => ({ error: { code: 'invalid_api_key', message: 'secret upstream details' } }) };
            }
        }), error => error.code === 'AI_UPSTREAM_ERROR' && error.status === 401 && error.upstreamCode === 'invalid_api_key' && !error.message.includes('secret'));
    });
});

test('OpenAI client handles malformed responses and aborted requests', async () => {
    const { request } = require('../src/services/ai/openai-client');
    await withOpenAISettings({ OPENAI_API_KEY: 'test-key', OPENAI_BASE_URL: null }, async () => {
        await assert.rejects(request({}, {
            async fetchImpl() { return { ok: true, json: async () => ({ unrelated: true }) }; }
        }), { code: 'AI_INVALID_RESPONSE' });
        await assert.rejects(request({}, {
            async fetchImpl() { throw Object.assign(new Error('Aborted'), { name: 'AbortError' }); }
        }), { code: 'AI_TIMEOUT', status: 504 });
    });
});

test('GPT-5.4 and GPT-5.6 requests disable reasoning for Chat Completions function calling', async () => {
    const { request } = require('../src/services/ai/openai-client');
    await withOpenAISettings({ OPENAI_API_KEY: 'test-key', OPENAI_BASE_URL: null, OPENAI_MODEL: 'gpt-5.4' }, async () => {
        for (const model of ['gpt-5.4', 'gpt-5.4-2026-03-05', 'gpt-5.6-terra', 'gpt-4.1-mini']) {
            await request({ model, messages: [{ role: 'user', content: 'Xin chào' }] }, {
                async fetchImpl(url, options) {
                    const payload = JSON.parse(options.body);
                    assert.equal(payload.model, model);
                    assert.equal(payload.reasoning_effort, /^gpt-5\.(?:4|6)/.test(model) ? 'none' : undefined);
                    return { ok: true, json: async () => ({ choices: [{ message: { content: 'Chào bạn' } }] }) };
                }
            });
        }
    });
});

test('GPT tool calls reject malformed arguments without querying the database', async () => {
    const { runStoreAssistant } = require('../src/services/store-ai');
    let requests = 0;
    const result = await runStoreAssistant({
        message: 'Tra cứu đơn hàng', userId: 7,
        db: { async query() { throw new Error('Malformed arguments must not reach the database'); } },
        async requestAI(body) {
            requests++;
            if (requests === 1) return { choices: [{ message: { content: null, tool_calls: [{
                type: 'function', id: 'bad_args', function: { name: 'get_order_status', arguments: '{invalid' }
            }] } }] };
            assert.match(JSON.parse(body.messages.at(-1).content).error, /không hợp lệ/);
            return { choices: [{ message: { content: 'Bạn muốn tra cứu mã đơn nào?' } }] };
        }
    });
    assert.equal(requests, 2);
    assert.match(result.reply, /mã đơn/);
});

test('GPT tool calling remains bounded and disables tools on the final request', async () => {
    const { runStoreAssistant } = require('../src/services/store-ai');
    let requests = 0;
    const result = await runStoreAssistant({
        message: 'Hướng dẫn thanh toán',
        async requestAI(body) {
            requests++;
            if (body.tool_choice === 'none') return { choices: [{ message: { content: 'Bạn có thể chọn COD.' } }] };
            return { choices: [{ message: { content: null, tool_calls: [{
                type: 'function', id: `call_${requests}`,
                function: { name: 'get_store_information', arguments: '{"topic":"payment"}' }
            }] } }] };
        }
    });
    assert.equal(requests, 3);
    assert.equal(result.reply, 'Chào bạn! Bạn có thể chọn COD.');
});

test('AI chat history is retained in the current Express session', () => {
    const { sessionHistory, productsForHistory } = require('../src/routes/ai-chat');
    const history = sessionHistory({ ai_chat_history: [
        { role: 'user', content: '  Xin chào  ' },
        { role: 'assistant', content: 'Chào bạn', products: [{ id: 1 }] },
        { role: 'system', content: 'not allowed' }
    ] });
    assert.equal(history.length, 2);
    assert.equal(history[0].content, 'Xin chào');
    assert.equal(history[1].products[0].id, 1);
    assert.deepEqual(productsForHistory([{ id: '2', name: 'Phone', price: '1000', thumbnail: '/phone.jpg' }]), [{
        id: 2, name: 'Phone', price: 1000, old_price: null, thumbnail: '/phone.jpg'
    }]);
});

test('coupon admin validation rejects unsafe values and normalizes valid input', () => {
    const { parseCouponPayload } = require('../src/core/coupon-validation');
    assert.throws(() => parseCouponPayload({
        code: 'TOO-MUCH', description: 'Sai', discount_type: 'percent', discount_value: 101
    }), /Giá trị giảm không hợp lệ/);
    assert.throws(() => parseCouponPayload({
        code: 'BAD HTML', description: 'Sai', discount_type: 'fixed', discount_value: -1
    }), /Mã giảm giá/);
    assert.deepEqual(parseCouponPayload({
        code: ' sale_10 ', description: ' Giảm hợp lệ ', discount_type: 'percent', discount_value: '10',
        min_order_value: '500000', max_discount: '', usage_limit: '20', expires_at: '2027-12-31', is_active: true
    }), {
        code: 'SALE_10', description: 'Giảm hợp lệ', discount_type: 'percent', discount_value: 10,
        min_order_value: 500000, max_discount: null, usage_limit: 20,
        expires_at: '2027-12-31 23:59:59', is_active: 1
    });
});

test('PHONE15 rejects carts containing a non-phone category', async () => {
    const coupon = {
        id: 5, code: 'PHONE15', description: 'Điện thoại', discount_type: 'percent', discount_value: 15,
        min_order_value: 5000000, max_discount: 2000000, usage_limit: 200, used_count: 0
    };
    const pool = { async query(sql) {
        if (sql.includes('SELECT * FROM coupons')) return [[coupon]];
        if (sql.includes('FROM user_coupons')) return [[]];
        if (sql.includes('FROM cart c JOIN products')) return [[{ category_id: 9 }]];
        throw new Error('Unexpected query: ' + sql);
    } };
    const route = loadRoute(path.join(root, 'src', 'routes', 'coupons.js'), '/validate', 'post', pool);
    const response = jsonResponse();
    await route.stack[0].handle({
        body: { code: 'PHONE15', order_total: 10000000 }, query: {}, session: { user_id: 1 }
    }, response);
    assert.equal(response.statusCode, 400);
    assert.match(response.body.error, /danh mục Điện thoại/);
});

test('startup data repair backfills contact subjects and reconciles aggregate stock', async () => {
    const queries = [];
    const { repairBusinessData } = require('../src/services/data-consistency');
    const result = await repairBusinessData({ async query(sql) {
        queries.push(sql);
        return [{ affectedRows: queries.length === 1 ? 4 : queries.length === 2 ? 1 : 2 }];
    } });
    assert.deepEqual(result, { contacts_backfilled: 4, product_stocks_synced: 1, inventory_opening_rows_added: 4 });
    assert.match(queries[0], /subject IS NULL OR TRIM\(subject\) = ''/);
    assert.match(queries[1], /SUM\(CASE WHEN is_active = 1 THEN stock ELSE 0 END\)/);
    assert.match(queries[1], /p\.stock <> totals\.variant_stock/);
    assert.match(queries[2], /Tồn kho ban đầu từ dữ liệu hiện có/);
    assert.match(queries[3], /inventory_movements/);
});

test('failed background jobs are retried after their handler throws', async () => {
    const queue = require('../src/services/job-queue');
    let attempts = 0;
    queue.register('regression_retry', async () => {
        attempts++;
        if (attempts === 1) throw new Error('temporary failure');
        return true;
    });
    const id = await queue.enqueue('regression_retry', {}, { maxAttempts: 2 });
    await new Promise(resolve => setTimeout(resolve, 650));
    assert.equal((await queue.get(id)).status, 'completed');
    assert.equal((await queue.get(id)).attempts, 2);
});

test('background queue persists jobs and owner metadata in the configured database', async () => {
    const queue = require('../src/services/job-queue');
    const rows = new Map();
    const database = {
        async query(sql, params) {
            if (sql.includes('INSERT INTO background_jobs')) {
                rows.set(params[0], {
                    id: params[0], type: params[1], payload: params[2], status: 'queued',
                    attempts: 0, max_attempts: params[3], owner_key: params[4], created_at: new Date()
                });
                return [{ affectedRows: 1 }];
            }
            if (sql.includes('FROM background_jobs WHERE id = ?')) {
                const row = rows.get(params[0]);
                return [[row ? { ...row, result: null, updated_at: row.created_at, completed_at: null } : undefined].filter(Boolean)];
            }
            throw new Error('Unexpected queue query: ' + sql);
        }
    };
    queue.register('regression_persisted', async () => true);
    queue.configure(database);
    try {
        const id = await queue.enqueue('regression_persisted', { value: 7 }, { ownerKey: 'session-e2e' });
        const job = await queue.get(id);
        assert.equal(rows.has(id), true);
        assert.deepEqual(job.payload, { value: 7 });
        assert.equal(job.owner_key, 'session-e2e');
        assert.equal(job.status, 'queued');
    } finally {
        queue.configure(null);
    }
});

test('registration, contacts, reorder and dashboard retain the repaired business fields', () => {
    const auth = fs.readFileSync(path.join(root, 'src', 'routes', 'auth.js'), 'utf8');
    const api = fs.readFileSync(path.join(root, 'src', 'routes', 'api.js'), 'utf8');
    const orders = fs.readFileSync(path.join(root, 'views', 'orders.html'), 'utf8');
    const orderDetail = fs.readFileSync(path.join(root, 'views', 'order-detail.html'), 'utf8');
    const dashboard = fs.readFileSync(path.join(root, 'views', 'admin', 'index.html'), 'utf8');
    const mail = fs.readFileSync(path.join(root, 'src', 'config', 'mail.js'), 'utf8');
    assert.match(auth, /INSERT INTO users \(full_name, email, phone, birthdate, gender, password\)/);
    assert.match(api, /INSERT INTO contacts \(user_id, full_name, email, phone, subject, message\)/);
    assert.match(orders, /product_id: item\.product_id, variant_id: item\.variant_id/);
    assert.match(orderDetail, /product_id: item\.product_id, variant_id: item\.variant_id/);
    assert.doesNotMatch(dashboard, /Thao tác nhanh|class="quick-action"/);
    assert.match(mail, /catch \(error\)[\s\S]*?throw error/);
});

test('product variants validate combinations and derive the default catalog values', () => {
    const { parseVariantPayload, variantSummary } = require('../src/core/product-variants');
    const variants = parseVariantPayload(JSON.stringify([
        { ram: '8GB', storage: '256GB', color: 'Đen', price: 20000000, old_price: 22000000, stock: 3 },
        { ram: '12GB', storage: '512GB', color: 'Trắng', price: 25000000, old_price: 27000000, stock: 2, is_default: true }
    ]));
    assert.equal(variants[1].is_default, true);
    assert.deepEqual(plain(variantSummary(variants, null)), {
        price: 25000000,
        old_price: 27000000,
        discount_percent: 7,
        stock: 5,
        ram: '12GB',
        storage: '512GB'
    });
    assert.throws(() => parseVariantPayload([
        { ram: '8GB', storage: '256GB', color: 'Đen', price: 1, stock: 1 },
        { ram: '8GB', storage: '256GB', color: 'Đen', price: 2, stock: 1 }
    ]), /trùng RAM, ROM và màu sắc/);
    assert.throws(() => parseVariantPayload([
        { sku: 'PHONE-256-BLACK', storage: '256GB', color: 'Đen', price: 1, stock: 1 },
        { sku: 'phone-256-black', storage: '256GB', color: 'Trắng', price: 2, stock: 1 }
    ]), /SKU .* đang được dùng cho nhiều phiên bản/);
});

test('variant selection is connected from admin and product detail through cart and orders', () => {
    const adminPage = fs.readFileSync(path.join(root, 'views', 'admin', 'products.html'), 'utf8');
    const detailPage = fs.readFileSync(path.join(root, 'views', 'product-detail.html'), 'utf8');
    const cartRoute = fs.readFileSync(path.join(root, 'src', 'routes', 'cart.js'), 'utf8');
    const orderRoute = fs.readFileSync(path.join(root, 'src', 'routes', 'orders.js'), 'utf8');
    assert.match(adminPage, /formData\.append\('variants', JSON\.stringify\(variants\)\)/);
    assert.match(adminPage, /data-field="color"/);
    assert.match(adminPage, /if \(savingProduct\) return/);
    assert.match(detailPage, /variant_id: selectedVariant \? selectedVariant\.id : null/);
    assert.match(detailPage, /updateVariantPriceAndStock\(selectedVariant\)/);
    assert.match(detailPage, /const displayName = sku \? `\$\{baseName\} – \$\{sku\}` : baseName/);
    assert.match(detailPage, /document\.getElementById\('productName'\)\.textContent = displayName/);
    assert.match(detailPage, /id="deliveryProvince"/);
    assert.match(detailPage, /function updateDeliveryEstimate\(item\)/);
    assert.match(detailPage, /id="mobilePurchaseBar"/);
    assert.match(detailPage, /addToCart\(productData\.product\.id, quantity, selectedVariant\?\.id \|\| null\)/);
    assert.match(detailPage, /id="imageViewer"/);
    assert.match(detailPage, /function changeViewerImage\(delta\)/);
    assert.match(cartRoute, /INSERT INTO cart \(user_id, product_id, variant_id, variant_identity, quantity\)/);
    assert.match(orderRoute, /INSERT INTO order_items \(order_id, product_id, variant_id, quantity, price\)/);
});
