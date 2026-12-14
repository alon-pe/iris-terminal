// "Show as JSON" (editor only): a global, or one node of it and everything below, in the Global viewer: a tab with
// the global as a tree, the JSON inside values opened up, a filter, the selected node beside it, Refresh and Open as JSON.
//
//  - hover a global's name or a subscript in ObjectScript code and click "Show ... as JSON", or right-click >
//    IRIS: Show Global as JSON. A subscript that is a variable or an expression (^mtempTest(var)) is asked for first;
//    while a debug session is paused, the box already holds that variable's value.
//  - in the viewer (media/globalJsonView.html): the name and each subscript at the top go to that level; "Open alone"
//    / "Open JSON" on a node opens it in its own tab (shown at once from what was read; its Refresh reads that node);
//    Open as JSON gives the JSON document.
//
// The nodes are read over the server's hidden Global Watch connection (watchPanel.ts readTree), never typed into a
// terminal. The text work is in globalJson.ts and globalRef.ts.

import * as vscode from 'vscode';
import { GlobalSpans, globalTargetAt } from './globalRef';
import { Sub, subscriptOf, subscriptFromInput, refText } from './globalJson';
import { GLOBAL_JSON_VIEW_HTML } from './globalJsonViewHtml';
import { globalWatchManager } from './watchPanel';
import type { Pattern, WatchRow } from './globalWatch';

const CMD = 'iris-terminal.globalJson.show';
const VIEW_TYPE = 'iris-terminal.globalView';
const SCHEME = 'iris-global';                 // Open as JSON: read-only documents served from memory
const MAX_NODES_KEY = 'iris-terminal.globalJson.maxNodes';
const HOVER_KEY = 'iris-terminal.globalJson.hover';
const VALUE_KEY = 'iris-terminal.globalJson.maxValueLength';     // characters of one value; a longer one is cut (…)
const DEBUG_TYPE = 'iris-terminal';

/** Where the global lives, and what an open terminal of that server can lend (so nothing is asked twice). */
export interface JsonPlace {
    serverId?: string;
    namespace?: string;
    encoding?: string;
    login?: { user: string; password: string };
}

export interface GlobalJsonDeps {
    /** The server / namespace of an editor (its isfs address or objectscript.conn). */
    editorPlace(uri: vscode.Uri): JsonPlace;
}

let deps: GlobalJsonDeps | undefined;

// ---- the value of a variable subscript -------------------------------------------------------------

/** The value of a plain variable in the paused debug session, if there is one (to prefill the box). */
async function debuggerValue(expression: string): Promise<string | undefined> {
    const s = vscode.debug.activeDebugSession;
    if (!s || s.type !== DEBUG_TYPE || !/^%?[A-Za-z][A-Za-z0-9]*(\(.*\))?$/.test(expression.trim())) return undefined;
    try {
        const frameId = (vscode.debug.activeStackItem as any)?.frameId;
        const r = await Promise.race([
            s.customRequest('evaluate', { expression: expression.trim(), context: 'watch', frameId }),
            new Promise(res => setTimeout(() => res(undefined), 2000))
        ]) as any;
        const v = r?.result;
        if (typeof v !== 'string' || v === '' || /^<[A-Z ]+>/.test(v)) return undefined;
        return v;
    } catch { return undefined; }
}

/** The subscripts to read: literals as written, each variable / expression asked for. Undefined = cancelled. */
async function subscriptsFor(ref: GlobalSpans, depth: number): Promise<Sub[] | undefined> {
    const subs: Sub[] = [];
    for (let i = 0; i < depth; i++) {
        const text = ref.slots[i].text;
        const lit = subscriptOf(text);
        if (lit) { subs.push(lit); continue; }
        if (text === '') { void vscode.window.showWarningMessage(`IRIS: subscript ${i + 1} of ^${ref.name} is empty.`); return undefined; }
        const known = await debuggerValue(text);
        const so = refText(ref.name, subs).replace(/\)$/, '') + (subs.length ? ',' : '(') + text + (i + 1 < depth ? ',…' : '') + ')';
        const typed = await vscode.window.showInputBox({
            title: `Show ${so} as JSON`,
            prompt: `Value of ${text}${known !== undefined ? ' (from the paused debug session)' : ''}. 123 is a number, ABC or "ABC" is text.`,
            value: known ?? '',
            placeHolder: 'the subscript, e.g. 123 or ABC',
            ignoreFocusOut: true,
            validateInput: v => subscriptFromInput(v) ? undefined : 'A subscript cannot be empty.'
        });
        if (typed === undefined) return undefined;
        const sub = subscriptFromInput(typed);
        if (!sub) return undefined;
        subs.push(sub);
    }
    return subs;
}

// ---- reading and showing ------------------------------------------------------------------------

async function pickServer(): Promise<string | undefined> {
    const config = vscode.workspace.getConfiguration();
    const servers: Record<string, any> = config.get('intersystems.servers') || config.get('interSystems.servers') || {};
    const names = Object.keys(servers);
    if (!names.length) { void vscode.window.showWarningMessage('IRIS: no servers are configured (intersystems.servers).'); return undefined; }
    if (names.length === 1) return names[0];
    const pick = await vscode.window.showQuickPick(names.map(n => ({
        label: `$(server) ${servers[n]?.description ? String(servers[n].description) : n}`, description: servers[n]?.webServer?.host || servers[n]?.host || '', detail: n
    })), { placeHolder: 'Read the global from which IRIS server?', ignoreFocusOut: true });
    return pick?.detail;
}

// ---- the viewer tabs --------------------------------------------------------------------------------

/** One viewer tab: which node it shows (base subscripts, and keys inside that node's JSON value) and what was read. */
interface View {
    panel: vscode.WebviewPanel;
    place: JsonPlace & { serverId: string };
    name: string;
    namespace?: string;          // from ^["NS"]name; otherwise the place's
    base: Sub[];
    json: string[];
    rows: WatchRow[];
    ns: string;                  // the namespace it was read in
    server: string;
    readAt: string;
    truncated: boolean;
    max: number;
    part?: string;               // opened from another tab's data: that tab's node
}

const views = new Set<View>();
const sameSubs = (a: Sub[], b: Sub[]) => a.length === b.length && a.every((x, i) => x.v === b[i].v);
const titleOf = (name: string, base: Sub[], json: string[], namespace?: string) =>
    refText(name, base, namespace) + (json.length ? ' › ' + json.join('.') : '');
const isUnder = (subs: Sub[], base: Sub[]) => subs.length >= base.length && base.every((b, i) => subs[i].v === b.v);

function settings() {
    const c = vscode.workspace.getConfiguration();
    return {
        max: Math.max(1, Math.min(1000000, c.get<number>(MAX_NODES_KEY, 5000) || 5000)),
        valueLimit: Math.max(100, Math.min(1000000, c.get<number>(VALUE_KEY, 4000) || 4000))
    };
}

/** Reads `base` and everything below. A message (and undefined) when it cannot, or there is nothing there. */
async function readNodes(place: JsonPlace & { serverId: string }, name: string, namespace: string | undefined, base: Sub[], quiet?: (m: string) => void) {
    const mgr = globalWatchManager();
    const say = (m: string, warn = true) => quiet ? quiet(m) : void (warn ? vscode.window.showWarningMessage(m) : vscode.window.showInformationMessage(m));
    if (!mgr) { say('IRIS: Show as JSON is not ready yet.'); return undefined; }
    const { max, valueLimit } = settings();
    const shown = refText(name, base, namespace);
    const pattern: Pattern = { name, slots: base.map(s => ({ type: s.t, value: s.v })), closed: false };
    let got;
    try {
        got = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `Reading ${shown}` },
            () => mgr.readTree(place.serverId, namespace || place.namespace, pattern, max, valueLimit, { encoding: place.encoding, login: place.login }));
    } catch (e: any) {
        const msg = e?.message || String(e);
        if (msg !== 'cancelled') say(`IRIS: could not read ${shown}: ${msg}`);
        return undefined;
    }
    const { result, namespace: ns, server } = got;
    if (result.error) { say(`IRIS: ${shown} in ${ns}: ${result.error}`); return undefined; }
    if (!result.rows.length) {
        say(result.exists ? `IRIS: ${shown} has no data in ${ns} (on ${server}).` : `IRIS: ^${name} does not exist in ${ns} (on ${server}).`, false);
        return undefined;
    }
    const cut = result.rows.filter(r => r.valueCut).length;
    if (result.truncated || result.scanLimit) {
        void vscode.window.showWarningMessage(
            `IRIS: ${shown} has more than ${max} nodes; the viewer shows the first ${max}. The limit is the setting ${MAX_NODES_KEY}.`,
            'Open Setting').then(a => { if (a) void vscode.commands.executeCommand('workbench.action.openSettings', MAX_NODES_KEY); });
    } else if (cut) {
        void vscode.window.showInformationMessage(`IRIS: ${cut} value${cut === 1 ? ' is' : 's are'} longer than ${valueLimit} characters and ${cut === 1 ? 'was' : 'were'} cut (marked …). The limit is the setting ${VALUE_KEY}.`);
    }
    return { rows: result.rows, ns, server, truncated: !!(result.truncated || result.scanLimit), max, readAt: new Date().toLocaleTimeString() };
}

function post(v: View, fresh: boolean, status?: string) {
    v.panel.title = titleOf(v.name, v.base, v.json, v.namespace);
    void v.panel.webview.postMessage({
        type: 'data', fresh, status, name: v.name, refNs: v.namespace, namespace: v.ns, server: v.server, base: v.base, json: v.json,
        rows: v.rows, readAt: v.readAt, truncated: v.truncated, max: v.max, part: v.part
    });
}

/** Refresh, or going to another level of the global (the name / a subscript at the top): read and show. */
async function reread(v: View, base: Sub[], json: string[]) {
    void v.panel.webview.postMessage({ type: 'busy', on: true, what: refText(v.name, base, v.namespace) });
    const got = await readNodes(v.place, v.name, v.namespace, base, m => void v.panel.webview.postMessage({ type: 'error', text: m }));
    void v.panel.webview.postMessage({ type: 'busy', on: false });
    if (!got) return;
    const moved = !sameSubs(base, v.base) || json.join('\u0001') !== v.json.join('\u0001');
    Object.assign(v, got, { base, json, part: undefined });
    post(v, moved);
}

function nonce(): string {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let out = '';
    for (let i = 0; i < 32; i++) out += chars.charAt(Math.floor(Math.random() * chars.length));
    return out;
}

/** Shows that node in a viewer tab: the one already showing it (read again), or a new one. `from`: the tab it was
 *  opened from, whose data already holds it (shown at once; Refresh reads it). */
async function openView(place: JsonPlace & { serverId: string }, name: string, namespace: string | undefined, base: Sub[], json: string[], from?: View): Promise<void> {
    const ns = (namespace || place.namespace || '').toUpperCase();
    const open = [...views].find(x => x.place.serverId.toLowerCase() === place.serverId.toLowerCase() && x.name === name &&
        (x.namespace || x.place.namespace || '').toUpperCase() === ns && sameSubs(x.base, base) && x.json.join('\u0001') === json.join('\u0001'));
    if (open) { open.panel.reveal(); await reread(open, base, json); return; }

    let data;
    if (from && isUnder(base, from.base)) {
        data = { rows: from.rows.filter(r => isUnder(r.subs, base)), ns: from.ns, server: from.server, truncated: from.truncated, max: from.max, readAt: from.readAt };
    } else {
        data = await readNodes(place, name, namespace, base);
        if (!data) return;
    }
    const panel = vscode.window.createWebviewPanel(VIEW_TYPE, titleOf(name, base, json, namespace), from ? vscode.ViewColumn.Active : vscode.ViewColumn.Beside,
        { enableScripts: true, retainContextWhenHidden: true });
    const n = nonce();
    panel.webview.html = GLOBAL_JSON_VIEW_HTML.split('{{NONCE}}').join(n).split('{{CSP}}').join(panel.webview.cspSource);
    const v: View = { panel, place, name, namespace, base, json, ...data, part: from ? titleOf(from.name, from.base, from.json, from.namespace) : undefined };
    views.add(v);
    panel.onDidDispose(() => views.delete(v));
    panel.webview.onDidReceiveMessage(async (m: any) => {
        if (!m || typeof m.type !== 'string') return;
        const subs = (x: any): Sub[] => Array.isArray(x) ? x.filter(s => s && (s.t === 'n' || s.t === 's') && typeof s.v === 'string').map(s => ({ t: s.t, v: s.v })) : [];
        const keys = (x: any): string[] => Array.isArray(x) ? x.map(String) : [];
        switch (m.type) {
            case 'ready': post(v, true); break;
            case 'refresh': await reread(v, v.base, v.json); break;
            case 'go': {
                const b = subs(m.subs), j = keys(m.json);
                if (sameSubs(b, v.base)) { v.json = j; post(v, true); }          // within what was read: no read needed
                else await reread(v, b, j);
                break;
            }
            case 'alone': await openView(v.place, v.name, v.namespace, subs(m.subs), keys(m.json), v); break;
            case 'openJson': await openJsonDoc(String(m.title || name), String(m.text || '')); break;
            case 'copy': await vscode.env.clipboard.writeText(String(m.text || '')); vscode.window.setStatusBarMessage('Copied ' + String(m.text || ''), 3000); break;
        }
    });
}

// ---- Open as JSON: read-only documents ---------------------------------------------------------------

const jsonDocs = new Map<string, string>();
let jsonSeq = 0;
async function openJsonDoc(title: string, text: string) {
    const id = String(++jsonSeq);
    jsonDocs.set(id, text);
    while (jsonDocs.size > 30) jsonDocs.delete(jsonDocs.keys().next().value as string);
    const file = title.replace(/"/g, '').replace(/[\\/:*?<>|\s›]+/g, '_').slice(0, 80) || 'global';
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.from({ scheme: SCHEME, path: '/' + file + '.json', query: id }));
    if (doc.languageId !== 'json') await vscode.languages.setTextDocumentLanguage(doc, 'json');
    await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preview: true });
}

/** Reads ref's first `depth` subscripts and everything below, and shows it in a viewer tab. */
export async function showGlobalJson(place: JsonPlace, ref: GlobalSpans, depth: number): Promise<void> {
    if (!deps) { void vscode.window.showErrorMessage('IRIS: Show as JSON is not ready yet.'); return; }
    const subs = await subscriptsFor(ref, depth);
    if (!subs) return;
    const serverId = place.serverId || await pickServer();
    if (!serverId) return;
    await openView({ ...place, serverId }, ref.name, ref.namespace, subs, []);
}

// ---- the editor: hover link and right-click command --------------------------------------------

interface ShowArgs { uri: string; line: number; character: number; depth: number }

function hoverText(ref: GlobalSpans, depth: number, line: number, character: number, uri: vscode.Uri): vscode.MarkdownString {
    const link = (d: number, label: string) =>
        `[$(json) ${label}](command:${CMD}?${encodeURIComponent(JSON.stringify([{ uri: uri.toString(), line, character, depth: d } as ShowArgs]))} "Read it from the server and show it in the Global viewer")`;
    const node = (d: number) => '^' + ref.name + (d ? '(' + ref.slots.slice(0, d).map(s => s.text).join(',') + ')' : '');
    const asks = ref.slots.slice(0, depth).filter(s => !subscriptOf(s.text)).map(s => s.text);
    const parts: string[] = [];
    if (depth > 0) parts.push(link(depth, `Show ${esc(node(depth))} as JSON`) + (asks.length ? ` *(asks for ${asks.map(esc).join(', ')})*` : ''));
    parts.push(link(0, depth > 0 ? `all of ^${ref.name}` : `Show ^${ref.name} as JSON`));
    const md = new vscode.MarkdownString(parts.join(' &nbsp;·&nbsp; '), true);
    md.isTrusted = { enabledCommands: [CMD] };
    return md;
}
const esc = (s: string) => s.replace(/[\\`*_{}\[\]<>()#+!|]/g, c => '\\' + c);

const OBJECTSCRIPT: vscode.DocumentSelector = [
    { language: 'objectscript' }, { language: 'objectscript-int' }, { language: 'objectscript-class' }, { language: 'objectscript-macros' }
];

class JsonHover implements vscode.HoverProvider {
    provideHover(doc: vscode.TextDocument, pos: vscode.Position): vscode.Hover | undefined {
        if (!vscode.workspace.getConfiguration().get<boolean>(HOVER_KEY, true)) return undefined;
        const line = doc.lineAt(pos.line).text;
        if (line.length > 4000) return undefined;
        const t = globalTargetAt(line, pos.character);
        if (!t) return undefined;
        // only on the name or on a subscript itself, not on the parens and commas between them
        const r = t.ref;
        let range: vscode.Range;
        if (t.depth === 0) {
            if (pos.character >= r.nameEnd) return undefined;
            range = new vscode.Range(pos.line, r.start, pos.line, r.nameEnd);
        } else {
            const s = r.slots[t.depth - 1];
            if (pos.character < s.start || pos.character >= s.end) return undefined;
            range = new vscode.Range(pos.line, s.start, pos.line, s.end);
        }
        return new vscode.Hover(hoverText(r, t.depth, pos.line, pos.character, doc.uri), range);
    }
}

async function showFromEditor(args?: ShowArgs) {
    let doc: vscode.TextDocument | undefined;
    let line: number, character: number, depth: number | undefined;
    if (args && typeof args.uri === 'string') {
        doc = vscode.workspace.textDocuments.find(d => d.uri.toString() === args.uri) ?? await vscode.workspace.openTextDocument(vscode.Uri.parse(args.uri));
        line = args.line; character = args.character; depth = args.depth;
    } else {
        const ed = vscode.window.activeTextEditor;
        if (!ed) { void vscode.window.showInformationMessage('IRIS: put the cursor on a global (its name or a subscript) first.'); return; }
        doc = ed.document; line = ed.selection.active.line; character = ed.selection.active.character;
    }
    const text = doc.lineAt(line).text;
    const t = globalTargetAt(text, character) ?? (character > 0 ? globalTargetAt(text, character - 1) : undefined);
    if (!t) { void vscode.window.showInformationMessage('IRIS: put the cursor on a global (its name or a subscript) first. Routine calls (do ^X, $$f^X) are not globals.'); return; }
    await showGlobalJson(deps!.editorPlace(doc.uri), t.ref, depth ?? t.depth);
}

export function registerGlobalJson(d: GlobalJsonDeps): vscode.Disposable[] {
    deps = d;
    return [
        vscode.commands.registerCommand(CMD, (args?: ShowArgs) => showFromEditor(args)),
        // Global Watch's "Node as JSON": one node it shows, and everything below it
        // (and the Data Inspector - Global Watch tab's Node as JSON, which lends its login so nothing is asked again)
        vscode.commands.registerCommand('iris-terminal.globalJson.showNode', async (a?: { serverId: string; namespace?: string; name: string; subs: Sub[]; encoding?: string; login?: { user: string; password: string } }) => {
            if (!a || !a.serverId || !/^%?[A-Za-z][A-Za-z0-9.]*$/.test(a.name || '')) return;
            await openView({ serverId: a.serverId, namespace: a.namespace, encoding: a.encoding, login: a.login }, a.name, a.namespace, a.subs || [], []);
        }),
        vscode.languages.registerHoverProvider(OBJECTSCRIPT, new JsonHover()),
        vscode.workspace.registerTextDocumentContentProvider(SCHEME, { provideTextDocumentContent: uri => jsonDocs.get(uri.query) ?? '' }),
        { dispose: () => { for (const v of [...views]) v.panel.dispose(); } }
    ];
}
