// Data Inspector - Global Watch (src/globalInspectorPanel.ts) against a fake VS Code and a fake hidden session.
//   node scripts/globalinspector-selftest.js      (after "npm run compile")
const Module = require('module');
const assert = require('assert');
const path = require('path');
const OUT = path.join(__dirname, '..', 'out');

const calls = { picks: [], input: [], clip: [], cmds: [], panels: [], queries: [], state: new Map() };
let pickAnswers = [];
function fakePanel(type, title) {
    const p = { type, title, posted: [], listeners: [], onDispose: [], revealed: 0,
        webview: { cspSource: 'vscode-resource:', html: '', postMessage: async m => { p.posted.push(m); return true; }, onDidReceiveMessage: f => { p.listeners.push(f); return { dispose() {} }; } },
        reveal() { p.revealed++; }, onDidDispose: f => { p.onDispose.push(f); return { dispose() {} }; }, dispose() { p.onDispose.forEach(f => f()); },
        send: async m => { for (const f of p.listeners) await f(m); } };
    calls.panels.push(p); return p;
}
const cmds = {};
const vscode = {
    ViewColumn: { Active: -1, Beside: -2 }, StatusBarAlignment: { Left: 1, Right: 2 },
    workspace: { onDidChangeConfiguration: () => ({ dispose() {} }), getConfiguration: () => ({ get: (k, d) => (k === 'intersystems.servers' ? { dev: { description: 'Dev box', host: 'dev.local', username: 'alon', password: 'pw' }, prod: { host: 'prod.local', username: 'alon' } } : d) }) },
    window: {
        createStatusBarItem: (id, align, prio) => (calls.status = { id, align, prio, shown: false, show() { this.shown = true; }, hide() { this.shown = false; }, dispose() {} }),
        showQuickPick: async (items, o) => { calls.picks.push({ items, o }); const a = pickAnswers.shift(); return typeof a === 'function' ? a(items) : a; },
        showInputBox: async o => { calls.input.push(o); return 'typed'; },
        showWarningMessage: async () => {}, setStatusBarMessage: () => {}, createWebviewPanel: fakePanel, activeTerminal: undefined
    },
    env: { clipboard: { writeText: async t => { calls.clip.push(t); } } },
    commands: { registerCommand: (id, f) => { cmds[id] = f; return { dispose() {} }; }, executeCommand: async (id, a) => { calls.cmds.push([id, a]); } }
};
// the hidden session: a fake WatchClient that answers from a canned table
const { EventEmitter } = require('events');
let answer = () => ({ exists: true, truncated: false, stop: 0, rows: [] });
class FakeClient extends EventEmitter {
    constructor(o) { super(); this.o = o; this.defaultNs = 'USER'; this.closeReason = ''; calls.client = this; }
    async connect() { if (this.o.pass === 'bad') throw new Error('Login failed'); }
    async listNamespaces() { return ['%SYS', 'LAB', 'USER']; }
    async query(pattern, ns, limit, valueLimit, delim, more) { calls.queries.push({ pattern, ns, limit, valueLimit, delim, more }); return answer(pattern, ns); }
    close() {} removeAllListeners() { return this; }
}
const origLoad = Module._load;
Module._load = function (req, parent) {
    if (req === 'vscode') return vscode;
    if (req === './watchClient' && parent && /globalInspectorPanel/.test(parent.filename)) return { WatchClient: FakeClient };
    return origLoad.apply(this, arguments);
};
const gi = require(path.join(OUT, 'globalInspectorPanel.js'));
const g = require(path.join(OUT, 'globalWatch.js'));
const ctx = { globalState: { get: k => calls.state.get(k), update: async (k, v) => { calls.state.set(k, v); } }, secrets: { get: async () => '', store: async () => {}, delete: async () => {} } };
const deps = { getSslMode: () => 'off', getRejectUnauthorized: () => false, getPort: () => 23, getSecretKey: (s, u) => s + u, activeTerminalServer: () => undefined };
const tick = () => new Promise(r => setTimeout(r, 0));

(async () => {
    // ---- prepareQuery: the WB rules ----
    const P = (ref, ns = 'USER', max = 1000, dl = '', list = ['USER', 'LAB']) => gi.prepareQuery(ref, ns, max, dl, 'USER', list);
    assert.strictEqual(P('mtemp(,400)').pattern.name, 'mtemp', 'the ^ may be left out');
    assert.strictEqual(P('mtemp(,400)').ref, 'mtemp(,400)', 'ref as typed');
    assert.strictEqual(P('^mtemp').pattern.slots.length, 0);
    assert.strictEqual(P('["LAB"]x(1)').ns, 'LAB', 'namespace in the reference');
    assert.strictEqual(P('^x', 'lab').ns, 'LAB', 'namespace upper-cased');
    assert.deepStrictEqual(P('^x', 'NOPE').error, 'There is no namespace NOPE');
    assert.deepStrictEqual(P('').error, 'Type a global - for example ^mtemp(,400)');
    assert.deepStrictEqual(P('^g=$P2=5').error, 'Choose a delimiter in Pieces to use $P (the value is split by it)');
    assert.ok(P('^g=$P2=5', 'USER', 1000, '*').pattern.filter, 'with a delimiter');
    assert.strictEqual(P('^x', 'USER', 10).max, 1000); assert.strictEqual(P('^x', 'USER', 99999).max, 50000); assert.strictEqual(P('^x', 'USER', 4000).max, 4000);
    assert.ok(/subscript/.test(P('^g(1,"a)').error), 'parse errors as words');

    // ---- the WB result ----
    const q = P('^LRTAB(69,300:400)=$P1="B"', 'LAB', 1000, '*');
    const r = gi.wbResult(q, { exists: true, truncated: true, stop: 1, rows: [
        { subs: [{ t: 'n', v: '69' }, { t: 'n', v: '300' }], value: 'B*1' },
        { subs: [{ t: 'n', v: '69' }, { t: 's', v: 'x' }], value: 'y'.repeat(20000), valueCut: true, valueLength: 25000 },
        { subs: [{ t: 'n', v: '70' }], value: null }] }, 12.4);
    assert.deepStrictEqual(r.rows, [{ s: ['n69', 'n300'], v: 'B*1' }, { s: ['n69', 'sx'], v: 'y'.repeat(20000), c: 25000 }, { s: ['n70'], g: 1 }]);
    assert.deepStrictEqual([r.ref, r.ns, r.name, r.k, r.exists, r.stop, r.max, r.ms, r.fp, r.dl, r.filter], ['^LRTAB(69,300:400)=$P1="B"', 'LAB', 'LRTAB', 2, 1, 1, 1000, 12, [1], '*', 1]);
    assert.ok(/value: piece 1 = "B"/.test(r.desc));

    // ---- the program WB reads with: no levels in between, the open pattern's own node only with a value ----
    const o = { id: 1, limit: 1000, valueLimit: 20000, namespace: 'USER', currentNamespace: 'USER' };
    const withLevels = g.buildQueryProgram(g.parsePattern('^g(1').pattern, o);
    const wb = g.buildQueryProgram(g.parsePattern('^g(1').pattern, { ...o, levels: false });
    assert.ok(withLevels.includes('f zwi=') && !wb.includes('f zwi='), 'no intermediate levels');
    assert.ok(wb.includes('s zwn=$na(^g(zs1)) i $d(@zwn)#2 {'), 'open pattern: its node only with a value');
    const closed = g.buildQueryProgram(g.parsePattern('^g(1)').pattern, { ...o, levels: false });
    assert.ok(!closed.includes('i $d(@zwn)#2 { s zwd') && closed.includes('s zwo=zwo_"|G"'), 'closed pattern: a node without value is listed (g)');

    // ---- the tab: pick, encoding, connect, init ----
    gi.registerGlobalInspector(ctx, deps);
    assert.ok(cmds['iris-terminal.openGlobalInspector'], 'command registered');
    assert.deepStrictEqual([calls.status.text, calls.status.command, calls.status.align, calls.status.shown], ['^ Global Watch', 'iris-terminal.openGlobalInspector', 1, true], 'status bar button, on the left');
    pickAnswers = [items => items.find(i => i.id === 'dev'), items => items.find(i => i.detail === 'utf8')];
    await cmds['iris-terminal.openGlobalInspector']();
    assert.strictEqual(calls.picks.length, 2, 'asks the server, then the encoding');
    assert.strictEqual(calls.picks[1].items[0].detail, 'windows1255', 'Hebrew first when nothing was chosen before');
    assert.strictEqual(calls.state.get('iris-terminal.globalWatchEncoding:dev'), 'utf8', 'remembered');
    const p = calls.panels[0];
    assert.strictEqual(p.title, 'Global Watch · Dev box');
    assert.ok(p.webview.html.includes('nonce-') && !p.webview.html.includes('{{NONCE}}'));
    assert.strictEqual(calls.client.o.encoding, 'utf8'); assert.strictEqual(calls.client.o.host, 'dev.local');
    await p.send({ type: 'ready' }); await tick();
    const init = p.posted.find(m => m.type === 'init');
    assert.deepStrictEqual([init.server, init.status, init.home, init.nsList], ['Dev box', 'connected', 'USER', ['%SYS', 'LAB', 'USER']]);

    // ---- a query ----
    answer = (pattern, ns) => ({ exists: true, truncated: false, stop: 0, rows: [{ subs: [{ t: 'n', v: '1' }], value: 'a*b' }] });
    await p.send({ type: 'query', tab: 1, req: 5, max: 1000, ns: 'LAB', ref: 'mtemp(1', dl: '*' });
    const shown = p.posted.find(m => m.type === 'show');
    assert.deepStrictEqual([shown.tab, shown.req, shown.res.ns, shown.res.ref, shown.res.rows], [1, 5, 'LAB', 'mtemp(1', [{ s: ['n1'], v: 'a*b' }]]);
    const qq = calls.queries[0];
    assert.deepStrictEqual([qq.ns, qq.limit, qq.valueLimit, qq.delim, qq.more], ['LAB', 1000, 20000, '*', { levels: false }]);
    await p.send({ type: 'query', tab: 1, req: 6, max: 1000, ns: 'USER', ref: '^g=$P1=1', dl: '' });
    assert.deepStrictEqual(p.posted.filter(m => m.type === 'error').pop(), { type: 'error', tab: 1, req: 6, message: 'Choose a delimiter in Pieces to use $P (the value is split by it)' });
    answer = () => ({ exists: false, truncated: false, rows: [], error: '<PROTECT>' });
    await p.send({ type: 'query', tab: 2, req: 7, max: 1000, ns: 'USER', ref: '^g' });
    assert.strictEqual(p.posted.filter(m => m.type === 'error').pop().message, '<PROTECT>');

    // ---- copy, JSON ----
    await p.send({ type: 'copy', text: '^g(1)="a"' });
    assert.deepStrictEqual(calls.clip, ['^g(1)="a"']);
    await p.send({ type: 'json', title: '^g(1)', json: '{"a":1}' });
    assert.deepStrictEqual(calls.cmds.pop(), ['iris-terminal.inspectJson', { server: 'Dev box', title: '^g(1)', json: '{"a":1}' }]);

    // Node as JSON: the Global viewer (Global Watch's window), with this tab's server, encoding and login
    await p.send({ type: 'nodeJson', ns: 'LAB', name: 'LRTAB', subs: ['n69', 'sx y'] });
    assert.deepStrictEqual(calls.cmds.pop(), ['iris-terminal.globalJson.showNode', { serverId: 'dev', namespace: 'LAB', name: 'LRTAB', subs: [{ t: 'n', v: '69' }, { t: 's', v: 'x y' }], encoding: 'utf8', login: { user: 'alon', password: 'pw' } }]);
    await p.send({ type: 'nodeJson', ns: 'LAB', name: 'bad name', subs: [] });
    assert.strictEqual(calls.cmds.length, 0, 'a bad name is refused');

    // ---- the connection drops; a query says so; Reconnect ----
    calls.client.closeReason = 'reset'; calls.client.emit('status', 'closed');
    assert.deepStrictEqual([p.posted.slice(-1)[0].status, p.posted.slice(-1)[0].err], ['disconnected', 'reset']);
    await p.send({ type: 'query', tab: 1, req: 8, max: 1000, ns: 'USER', ref: '^g' });
    assert.ok(/Not connected to Dev box: reset/.test(p.posted.filter(m => m.type === 'error').pop().message));
    await p.send({ type: 'reconnect' });
    assert.strictEqual(p.posted.slice(-1)[0].status, 'connected');

    // ---- the same server again: its tab comes to the front, nothing asked ----
    pickAnswers = [items => items.find(i => i.id === 'dev')];
    const before = calls.picks.length;
    await cmds['iris-terminal.openGlobalInspector']();
    assert.strictEqual(p.revealed, 1); assert.strictEqual(calls.picks.length, before + 1); assert.strictEqual(calls.panels.length, 1);
    assert.ok(calls.picks[before].items.find(i => i.id === 'dev').description.includes('open'));
    // closed: asked again next time, the last encoding offered first
    p.dispose();
    pickAnswers = [items => items.find(i => i.id === 'dev'), undefined];
    await cmds['iris-terminal.openGlobalInspector']();
    assert.strictEqual(calls.picks.slice(-1)[0].items[0].detail, 'utf8', 'last encoding first');
    assert.strictEqual(calls.panels.length, 1, 'backing out opens nothing');

    console.log('ok  Data Inspector - Global Watch: WB query rules and result, server + encoding, session, query / error / copy / JSON / Node as JSON, status bar button, reconnect, one tab per server');
})().catch(e => { console.error(e); process.exit(1); });
