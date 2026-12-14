// The Fill-in tab (src/extension.ts) against a fake VS Code and a fake terminal: the empty box, Run, the fields,
// Clear, which runs go into History (only runs from the tab), the list's load / ▶ / star / Clear history, snippets,
// and picking the terminal.     node scripts/fillin-selftest.js
const Module = require('module');
const assert = require('assert');
const path = require('path');
const OUT = path.join(__dirname, '..', 'out');

const warnAnswers = [];          // answers for showWarningMessage, in order
const quickPickAnswers = [];     // answers for showQuickPick (index into the items)
const calls = { info: [], warn: [], cmds: [] };
const nsPicks = [];               // the namespace lists shown
let onOpen = null;                // what 'iris-terminal.open' does (the server pick + a new terminal)
class EventEmitter { constructor() { this.l = []; this.event = f => { this.l.push(f); return { dispose() {} }; }; } fire(x) { this.l.forEach(f => f(x)); } dispose() {} }
class Disposable { constructor(f) { this.f = f; } dispose() { if (this.f) this.f(); } static from() { return new Disposable(); } }
const vscode = {
    EventEmitter, Disposable,
    ThemeIcon: class { constructor(id) { this.id = id; } }, ThemeColor: class { constructor(id) { this.id = id; } },
    TreeItem: class { constructor(l) { this.label = l; } }, TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    MarkdownString: class { constructor(v) { this.value = v || ''; } appendMarkdown(x) { this.value += x; return this; } appendCodeblock(x) { this.value += x; return this; } },
    Range: class { constructor(...a) { this.a = a; } }, Position: class { constructor(l, c) { this.line = l; this.character = c; } },
    Uri: { parse: s => ({ toString: () => s }), file: s => ({ fsPath: s, toString: () => s }), joinPath: (u, ...p) => ({ toString: () => [u, ...p].join('/') }) },
    QuickPickItemKind: { Separator: -1 }, InputBoxValidationSeverity: { Info: 1, Warning: 2, Error: 3 },
    StatusBarAlignment: { Left: 1, Right: 2 }, ViewColumn: { Active: -1, Beside: -2 }, ProgressLocation: { Window: 10, Notification: 15 },
    ConfigurationTarget: { Global: 1 }, TerminalExitReason: {},
    workspace: {
        getConfiguration: () => ({ get: (k, d) => d, update: async () => {} }), findFiles: async () => [], fs: { readFile: async () => new Uint8Array() },
        onDidChangeConfiguration: () => ({ dispose() {} }), textDocuments: []
    },
    window: {
        showInformationMessage: async m => { calls.info.push(m); }, showWarningMessage: async m => { calls.warn.push(m); return warnAnswers.shift(); },
        showErrorMessage: async m => { calls.warn.push(m); }, setStatusBarMessage: () => ({ dispose() {} }), activeTerminal: undefined, activeTextEditor: undefined,
        showQuickPick: async items => { const i = quickPickAnswers.shift(); return i === undefined ? undefined : items[i]; },
        showInputBox: async () => undefined,
        createQuickPick: () => {
            const qp = { items: [], activeItems: [], selectedItems: [], value: '', hs: [], as: [],
                onDidAccept: f => qp.as.push(f), onDidHide: f => qp.hs.push(f), hide() { qp.hs.forEach(f => f()); }, dispose() {},
                show() { setTimeout(() => { qp.selectedItems = [qp.activeItems[0] || qp.items[0]]; nsPicks.push(qp.items.map(i => i.label)); qp.as.forEach(f => f()); }, 5); } };
            return qp;
        }
    },
    commands: { executeCommand: async (...a) => { calls.cmds.push(a[0]); return a[0] === 'iris-terminal.open' && onOpen ? onOpen() : undefined; }, registerCommand: () => ({ dispose() {} }) },
    debug: {}, languages: {}, env: { clipboard: { writeText: async () => {} } }
};
const origLoad = Module._load;
Module._load = function (req) { return req === 'vscode' ? vscode : origLoad.apply(this, arguments); };
const ext = require(OUT + '/extension');
const T = ext._fillInForTests;
const mem = {};
const context = { globalState: { get: k => mem[k], update: async (k, v) => { mem[k] = JSON.parse(JSON.stringify(v)); } }, subscriptions: [] };
T.setContext(context);

// a terminal: what is written to it
const writes = [];
function terminal(name, ns) {
    const term = { name, show() {} };
    const s = { terminal: term, serverId: 'dev', serverDisplayName: 'Dev', host: '127.0.0.1', user: 'u', pass: 'p', lastKnownNS: ns, isAlive: true, ready: true, encoding: 'utf8',
        client: { write: b => writes.push([name, Buffer.from(b).toString('utf8')]) } };
    ext.sessions.set(term, s);
    return s;
}
const dev = terminal('Dev - ACC', 'ACC');

// the tab
const posted = [];
let handler;
let visibilityChanged;
const view = { visible: true, webview: { options: {}, html: '', cspSource: 'vscode-webview:', postMessage: async m => { posted.push(m); return true; }, onDidReceiveMessage: f => { handler = f; return { dispose() {} }; } },
    onDidDispose: () => ({ dispose() {} }), onDidChangeVisibility: f => { visibilityChanged = f; return { dispose() {} }; } };
const showTab = async () => { view.visible = false; visibilityChanged(); view.visible = true; visibilityChanged(); await wait(5); };
new T.FillInViewProvider().resolveWebviewView(view);
const send = m => handler(m);
const last = t => posted.filter(m => m.type === t).pop();
const count = t => posted.filter(m => m.type === t).length;
const history = () => (mem['iris-terminal.fillInHistory'] || []);
const wait = ms => new Promise(r => setTimeout(r, ms));

(async () => {
    assert.ok(view.webview.html.includes('id="items"') && view.webview.html.includes('Favorites'), 'the page has the list');
    await send({ type: 'ready' });
    assert.deepStrictEqual([last('scratch').target, last('list').history.length], ['Dev - ACC', 0], 'empty box first; target = the only terminal');

    // 1. pasted code without variables: straight to the terminal, into History
    await send({ type: 'runScratch', text: 'w 1+1' });
    assert.deepStrictEqual(writes.pop(), ['Dev - ACC', 'w 1+1\r']);
    assert.deepStrictEqual(history().map(e => [e.code, e.namespace, e.terminal]), [['w 1+1', 'ACC', 'Dev - ACC']]);
    assert.ok(/Dev - ACC/.test(last('ran').terminal) && last('list').history.length === 1);

    // 2. pasted code with a variable: the fields first, nothing written
    await send({ type: 'runScratch', text: 's x=$$Get^Rtn(id) w x' });
    assert.strictEqual(writes.length, 0);
    const ld = last('load');
    assert.ok(ld.parts.some(p => p.key === 'variable:id') && /Fill in id/.test(ld.note), JSON.stringify(ld.note));
    await send({ type: 'submit', values: { 'variable:id': '5' } });
    assert.deepStrictEqual(writes.pop(), ['Dev - ACC', 's x=$$Get^Rtn(5) w x\r']);
    assert.deepStrictEqual(history()[0].values, { 'variable:id': '5' }, 'the values it ran with');
    // run again with another value: the code stays in the tab after a run
    await send({ type: 'submit', values: { 'variable:id': '6' } });
    assert.deepStrictEqual(writes.pop(), ['Dev - ACC', 's x=$$Get^Rtn(6) w x\r']);
    assert.deepStrictEqual([history().length, history()[0].runs, history()[0].values['variable:id']], [2, 2, '6'], 'same code: one entry, counted, latest values');

    // 3. Ctrl+Alt+R with nothing to fill in: straight to the terminal, NOT in History
    await T.sendCodeToIris('w "hi"', undefined);
    assert.deepStrictEqual(writes.pop(), ['Dev - ACC', 'w "hi"\r']);
    assert.strictEqual(history().length, 2, 'direct runs are not kept');
    // Ctrl+Alt+R with a variable: in the tab (its terminal shown); cleared without running: NOT in History
    const loadsBefore = count('load');
    await T.sendCodeToIris('d Show^Rtn(who)', undefined);
    assert.strictEqual(count('load'), loadsBefore + 1);
    assert.strictEqual(last('load').terminal, 'Dev - ACC');
    await send({ type: 'clear' });
    assert.ok(last('scratch'), 'Clear: back to the empty box');
    assert.strictEqual(history().length, 2, 'cleared without running: not kept');
    // Ctrl+Alt+R with a variable, filled in and run: kept
    await T.sendCodeToIris('d Show^Rtn(who)', undefined);
    await send({ type: 'submit', values: { 'variable:who': '"me"' } });
    assert.deepStrictEqual(writes.pop(), ['Dev - ACC', 'd Show^Rtn("me")\r']);
    assert.strictEqual(history()[0].code, 'd Show^Rtn(who)');

    // 4. the list: click loads with the values it ran with (nothing written); ▶ runs it again
    const get = history().find(e => e.code.startsWith('s x='));
    await send({ type: 'itemLoad', kind: 'h', id: get.id });
    assert.strictEqual(writes.length, 0, 'a click only loads');
    assert.deepStrictEqual([last('load').initial['variable:id'], last('load').target], ['6', 'Dev - ACC (in ACC)']);
    await send({ type: 'itemRun', kind: 'h', id: get.id });
    assert.deepStrictEqual(writes.pop(), ['Dev - ACC', 's x=$$Get^Rtn(6) w x\r']);
    // the terminal moved to another namespace: an entry from ACC switches back first
    dev.lastKnownNS = 'USER';
    await send({ type: 'itemRun', kind: 'h', id: get.id });
    assert.deepStrictEqual(writes.pop(), ['Dev - ACC', 'zn "ACC" s x=$$Get^Rtn(6) w x\r']);
    dev.lastKnownNS = 'ACC';

    // 5. star, Clear history (asks; favorites stay), delete
    await send({ type: 'itemFav', id: get.id, fav: true });
    assert.ok(history().find(e => e.id === get.id).fav);
    warnAnswers.push(undefined);                                     // the question answered with Cancel
    await send({ type: 'historyClear' });
    assert.strictEqual(history().length, 3);
    warnAnswers.push('Clear History');
    await send({ type: 'historyClear' });
    assert.deepStrictEqual(history().map(e => e.id), [get.id], 'only the favorite is left');
    assert.ok(/Favorites stay/.test(calls.warn.pop()));

    // 6. snippets: ▶ asks the namespace (Enter = current), runs, and goes into History
    mem['iris-terminal.snippets'] = [{ id: 'sn1', name: 'Count', code: 'w $o(^G(""),-1)', created: 1 }];
    await send({ type: 'ready' });
    assert.deepStrictEqual(last('list').snippets.map(x => [x.id, x.name]), [['sn1', 'Count']]);
    await send({ type: 'itemRun', kind: 's', id: 'sn1' });
    await wait(30);
    assert.deepStrictEqual(writes.pop(), ['Dev - ACC', 'w $o(^G(""),-1)\r']);
    assert.ok(history().some(e => e.code === 'w $o(^G(""),-1)'));
    // a snippet with a variable: ▶ only loads it (asks for the values)
    mem['iris-terminal.snippets'].push({ id: 'sn2', name: 'One', code: 'zw ^G(id)', created: 2 });
    await send({ type: 'itemRun', kind: 's', id: 'sn2' });
    assert.strictEqual(writes.length, 0);
    assert.ok(/Fill in the variables/.test(last('load').note));

    // 7. two terminals: "change" picks the one code from the tab runs in
    terminal('Prod - LIVE', 'LIVE');
    quickPickAnswers.push(1);
    await send({ type: 'clear' });
    await send({ type: 'pickTerminal' });
    assert.strictEqual(last('target').text, 'Prod - LIVE');
    await send({ type: 'runScratch', text: 'w 2' });
    assert.deepStrictEqual(writes.pop(), ['Prod - LIVE', 'w 2\r']);
    await send({ type: 'runScratch', text: 'w 3' });
    assert.deepStrictEqual(writes.pop(), ['Prod - LIVE', 'w 3\r'], 'the last terminal used is used again');

    // 9. Ctrl+Alt+R: the cursor goes to the first field once the tab has the focus (focusStart after the tab's focus command)
    posted.length = 0;
    quickPickAnswers.push(0);                                        // two terminals open now: Ctrl+Alt+R asks which
    await T.sendCodeToIris('d Show^Rtn(who)', undefined);
    const order = posted.map(m => m.type);
    assert.ok(order.indexOf('load') >= 0 && order.lastIndexOf('focusStart') > order.indexOf('load'), JSON.stringify(order));
    assert.ok(calls.cmds.includes('iris-terminal.fillIn.focus'));
    // ... and that opening is not "the tab clicked by hand": the code stays
    await showTab();
    assert.ok(!posted.some(m => m.type === 'scratch'), 'just opened by Ctrl+Alt+R: kept');

    // 10. the tab clicked by hand later: the empty box (the code that was there is cleared)
    const realNow = Date.now;
    Date.now = () => realNow() + 5000;
    posted.length = 0;
    await showTab();
    assert.ok(last('scratch'), 'clicked by hand: back to the empty box');
    // a snippet being edited is kept
    await send({ type: 'clear' });
    mem['iris-terminal.snippets'] = [{ id: 'sn9', name: 'Keep', code: 'w 9', created: 1 }];
    posted.length = 0;
    await showTab();
    assert.ok(!posted.some(m => m.type === 'scratch'), 'nothing in it: nothing to clear');
    Date.now = realNow;

    // 11. the terminal is closed (after a run from the tab): Run does not "run" into it
    function closeAll() { for (const [t, x] of [...ext.sessions]) { x.isAlive = false; ext.sessions.delete(t); } }
    await send({ type: 'runScratch', text: 's a=$$F^R(id)' });                 // fields; then a run in Prod
    await send({ type: 'submit', values: { 'variable:id': '1' } });
    assert.deepStrictEqual(writes.pop(), ['Prod - LIVE', 's a=$$F^R(1)\r']);
    closeAll();
    // none open: Run asks for a server (a terminal opens), then the namespace; nothing goes to the closed one
    onOpen = () => terminal('New - USER', 'USER');
    posted.length = 0; nsPicks.length = 0;
    await send({ type: 'submit', values: { 'variable:id': '2' } });
    await wait(30);
    assert.ok(calls.cmds.includes('iris-terminal.open'), 'opens a terminal (asks the server)');
    assert.strictEqual(nsPicks.length, 1, 'then asks the namespace');
    assert.deepStrictEqual(nsPicks[0].slice(0, 2), ['USER', 'LIVE'], 'the namespace it ran in before is offered next to the current one');
    assert.deepStrictEqual(writes.pop(), ['New - USER', 'zn "LIVE" s a=$$F^R(2)\r'], 'Enter takes the preselected namespace (where it ran before): zn there');
    assert.strictEqual(last('ran').terminal, 'New - USER');
    // the user cancels the server pick: nothing is sent, no "Ran"
    closeAll();
    onOpen = () => undefined;
    posted.length = 0;
    await send({ type: 'submit', values: { 'variable:id': '3' } });
    assert.strictEqual(writes.length, 0);
    assert.ok(!posted.some(m => m.type === 'ran'), 'no "Ran" when nothing was sent');
    onOpen = null;

    // 8. the kill note while typing in the empty box; nothing to run
    await send({ type: 'editKills', text: 'k ^Data' });
    assert.ok(last('editKillsResult').kills.length === 1);
    await send({ type: 'runScratch', text: '   ' });
    assert.ok(/nothing to run/.test(calls.info.pop()));
    // Esc: back to the editor, the tab keeps what it has
    await send({ type: 'escape' });
    assert.strictEqual(calls.cmds.pop(), 'workbench.action.focusActiveEditorGroup');

    console.log('ok  Fill-in tab: empty box Run, fields, Clear, History only for runs from the tab, list load / run / star / clear, snippets, terminal choice');
    process.exit(0);
})().catch(e => { console.error('FAILED', e); process.exit(1); });
