// The Global viewer's extension side (src/globalJsonFeature.ts) against a fake VS Code; the server read is stubbed.
// Tabs, the page's messages, which actions read the server and which do not.     node scripts/globalview-selftest.js
const Module = require('module');
const assert = require('assert');
const OUT = require('path').join(__dirname, '..', 'out');
const calls = { input: [], reads: [], info: [], warn: [], docs: [], clip: [], panels: [] };
let inputAnswer = '5';
const cmds = {}; let hover, content;
class Uri { constructor(o) { Object.assign(this, o); } toString() { return this.scheme + ':' + this.path + '?' + this.query; } static from(o) { return new Uri(o); } static parse(s) { return { toString: () => s }; } }
function fakePanel(type, title, col, opts) {
  const p = { type, title, col, opts, posted: [], revealed: 0, disposed: false, listeners: [], onDispose: [],
    webview: { cspSource: 'vscode-resource:', html: '', postMessage: async m => { p.posted.push(m); return true; }, onDidReceiveMessage: f => { p.listeners.push(f); return { dispose() {} }; } },
    reveal() { p.revealed++; }, onDidDispose: f => { p.onDispose.push(f); return { dispose() {} }; }, dispose() { p.disposed = true; p.onDispose.forEach(f => f()); },
    send: async m => { for (const f of p.listeners) await f(m); } };
  calls.panels.push(p); return p;
}
const vscode = {
  Range: class { constructor(...a) { this.a = a; } }, Uri, MarkdownString: class { constructor(v) { this.value = v; } },
  Hover: class { constructor(c, r) { this.contents = c; this.range = r; } }, EventEmitter: class { constructor() { this.event = () => ({ dispose() {} }); } fire() {} dispose() {} },
  ProgressLocation: { Window: 10, Notification: 15 }, ViewColumn: { Beside: -2, Active: -1 },
  workspace: { getConfiguration: () => ({ get: (k, d) => d }), textDocuments: [], openTextDocument: async u => ({ uri: u, languageId: 'plaintext' }), registerTextDocumentContentProvider: (s, p) => { content = p; return { dispose() {} }; } },
  window: {
    showInputBox: async o => { calls.input.push(o); return inputAnswer; }, showQuickPick: async () => undefined, withProgress: async (o, f) => f(),
    showInformationMessage: async m => { calls.info.push(m); }, showWarningMessage: async m => { calls.warn.push(m); }, showErrorMessage: async m => { calls.warn.push(m); },
    setStatusBarMessage: () => {}, activeTextEditor: undefined, showTextDocument: async d => { calls.docs.push(d.uri); }, createWebviewPanel: fakePanel
  },
  env: { clipboard: { writeText: async t => { calls.clip.push(t); } } },
  debug: { activeDebugSession: undefined, activeStackItem: undefined },
  commands: { registerCommand: (id, f) => { cmds[id] = f; return { dispose() {} }; }, executeCommand: async () => {} },
  languages: { registerHoverProvider: (s, p) => { hover = p; return { dispose() {} }; }, setTextDocumentLanguage: async (d, l) => { d.languageId = l; return d; } }
};
const origLoad = Module._load;
Module._load = function (req) { return req === 'vscode' ? vscode : origLoad.apply(this, arguments); };
const n = v => ({ t: 'n', v }), s = v => ({ t: 's', v });
let server = [];        // all nodes of ^mtempTest
const readTree = async (serverId, ns, pattern) => {
  calls.reads.push([serverId, ns, pattern.slots.map(x => x.value)]);
  const base = pattern.slots.map(x => x.value);
  const rows = server.filter(r => base.every((b, i) => r.subs[i] && r.subs[i].v === b));
  return { result: { exists: true, truncated: false, rows }, namespace: (ns || 'USER').toUpperCase(), server: 'Dev' };
};
require(OUT + '/watchPanel').globalWatchManager = () => ({ readTree });
const f = require(OUT + '/globalJsonFeature');
const { globalSpans } = require(OUT + '/globalRef');
f.registerGlobalJson({ editorPlace: () => ({ serverId: 'dev', namespace: 'user' }) });
const j = o => JSON.stringify({ data: o });
server = [{ subs: [], value: '83' }, { subs: [n('5')], value: j({ graceType: 'PARTIAL', loanPeriod: 240 }) }, { subs: [n('6')], value: j({ graceType: 'FULL' }) }];
const text = ' set ^mtempTest(var)=1';
const doc = { uri: { toString: () => 'file:///a.mac' }, lineAt: () => ({ text }) };
vscode.workspace.textDocuments.push(doc);
(async () => {
  // the editor: var asked (5), then a viewer tab for ^mtempTest(5)
  await cmds['iris-terminal.globalJson.show']({ uri: 'file:///a.mac', line: 0, character: text.indexOf('var') + 1, depth: 1 });
  assert.strictEqual(calls.reads.length, 1);
  assert.deepStrictEqual(calls.reads[0], ['dev', 'user', ['5']]);
  const p1 = calls.panels[0];
  assert.strictEqual(p1.type, 'iris-terminal.globalView');
  assert.strictEqual(p1.title, '^mtempTest(5)');
  assert.ok(p1.opts.enableScripts && p1.opts.retainContextWhenHidden);
  assert.ok(/nonce-[A-Za-z0-9]{32}/.test(p1.webview.html) && p1.webview.html.includes('vscode-resource:') && !p1.webview.html.includes('{{'), 'CSP and nonce filled in');
  await p1.send({ type: 'ready' });
  const d1 = p1.posted.find(m => m.type === 'data');
  assert.deepStrictEqual([d1.name, d1.namespace, d1.server, d1.base, d1.json, d1.rows.length], ['mtempTest', 'USER', 'Dev', [n('5')], [], 1]);
  // Open JSON on it (alone, json []) from its own tab: the same node -> that tab is revealed and read again, no new tab
  // "data" inside its JSON: a new tab from what was read, no server read
  await p1.send({ type: 'alone', subs: [n('5')], json: ['data'] });
  assert.strictEqual(calls.panels.length, 2);
  assert.strictEqual(calls.reads.length, 1, 'opening a part of what was read needs no read');
  const p2 = calls.panels[1];
  assert.strictEqual(p2.title, '^mtempTest(5) › data');
  await p2.send({ type: 'ready' });
  const d2 = p2.posted.find(m => m.type === 'data');
  assert.deepStrictEqual([d2.json, d2.part, d2.rows.length], [['data'], '^mtempTest(5)', 1]);
  // its Refresh reads ^mtempTest(5) (the global node holding the JSON)
  server[1].value = j({ graceType: 'FULL', loanPeriod: 360 });
  await p2.send({ type: 'refresh' });
  assert.deepStrictEqual(calls.reads[1], ['dev', 'user', ['5']]);
  const d3 = p2.posted.filter(m => m.type === 'data').pop();
  assert.ok(d3.rows[0].value.includes('360') && d3.part === undefined && d3.fresh === false, 'refreshed in place, the tab keeps its open nodes');
  assert.deepStrictEqual(p2.posted.filter(m => m.type === 'busy').map(m => m.on), [true, false]);
  // the header: the name (all of ^mtempTest) -> read the whole global into this tab
  await p1.send({ type: 'go', subs: [], json: [] });
  assert.deepStrictEqual(calls.reads[2], ['dev', 'user', []]);
  const d4 = p1.posted.filter(m => m.type === 'data').pop();
  assert.deepStrictEqual([d4.base, d4.rows.length, d4.fresh, p1.title], [[], 3, true, '^mtempTest']);
  // a JSON part of the same base: no read
  await p1.send({ type: 'go', subs: [], json: [] });
  assert.strictEqual(calls.reads.length, 3);
  // Open alone on ^mtempTest(6) from the whole-global tab: no read
  await p1.send({ type: 'alone', subs: [n('6')], json: [] });
  assert.strictEqual(calls.reads.length, 3);
  assert.strictEqual(calls.panels[2].title, '^mtempTest(6)');
  // Open as JSON and Copy path
  await p1.send({ type: 'openJson', title: '^mtempTest', text: '{"5":{}}' });
  assert.strictEqual(calls.docs[0].scheme, 'iris-global');
  assert.strictEqual(calls.docs[0].path, '/^mtempTest.json');
  assert.strictEqual(content.provideTextDocumentContent(calls.docs[0]), '{"5":{}}');
  await p1.send({ type: 'copy', text: '^mtempTest(5) › data' });
  assert.deepStrictEqual(calls.clip, ['^mtempTest(5) › data']);
  // showing a node that already has a tab: that tab, read again
  const before = calls.panels.length;
  await f.showGlobalJson({ serverId: 'dev', namespace: 'user' }, globalSpans('^mtempTest(6)')[0], 1);
  assert.strictEqual(calls.panels.length, before);
  assert.strictEqual(calls.panels[2].revealed, 1);
  // a node with nothing: a message, no empty tab
  await f.showGlobalJson({ serverId: 'dev', namespace: 'user' }, globalSpans('^mtempTest(99)')[0], 1);
  assert.strictEqual(calls.panels.length, before);
  assert.ok(/has no data/.test(calls.info.pop()));
  // a failed refresh shows in the tab, not as a popup
  const saved = server; server = [];
  await p1.send({ type: 'refresh' });
  assert.ok(/has no data/.test(p1.posted.filter(m => m.type === 'error').pop().text));
  server = saved;
  // closing a tab forgets it
  calls.panels[2].dispose();
  await f.showGlobalJson({ serverId: 'dev', namespace: 'user' }, globalSpans('^mtempTest(6)')[0], 1);
  assert.strictEqual(calls.panels.length, before + 1, 'a closed tab is not reused');
  console.log('ok  Global viewer (extension side): tabs, ready/data, Open alone without a read, Refresh, header levels, Open as JSON, Copy path');
})().catch(e => { console.error('FAILED', e); process.exit(1); });
