// Data Inspector - Global Watch: the WB screen WBGlobalWatch as an editor tab (media/globalInspector.html), one per
// server, each with its own hidden IRIS session (the same kind Global Watch and Manage Locks use).
// Separate from the Global Watch panel: nothing is shared or saved - every new tab starts fresh, like the WB screen.
//
// The page sends { type: 'query', tab, req, max, ns, ref, dl }; this reads the global and answers with the same
// result WBGlobalWatch's Query builds ({ ref, ns, name, desc, k, exists, stop, max, ms, time, fp, dl, filter, rows }),
// or an error. JSON ({ } JSON, Node as JSON) goes to the Data Inspector.

import * as vscode from 'vscode';
import * as crypto from 'crypto';
import { WatchClient, WatchSslMode } from './watchClient';
import { GLOBAL_INSPECTOR_HTML } from './globalInspectorHtml';
import { describePattern, filterPieces, NS_RE, parsePattern, Pattern, QueryResult } from './globalWatch';

export interface InspectorDeps {
    getSslMode(): WatchSslMode;
    getRejectUnauthorized(): boolean;
    getPort(): number;
    getSecretKey(serverId: string, user: string): string;
    /** The server of the active IRIS terminal, if one is focused (offered first). */
    activeTerminalServer(): string | undefined;
}

const ENCODING_KEY = 'iris-terminal.globalWatchEncoding:';     // shared with Global Watch: the last choice is offered first
const VALUE_LIMIT = 20000;

function serverList(): Record<string, any> {
    const config = vscode.workspace.getConfiguration();
    return config.get('intersystems.servers') || config.get('interSystems.servers') || {};
}

/** A WB result row: s = subscripts ("n12" / "sabc"), v = the value (absent: none), c = full length when cut, g = no value, nodes below. */
export interface WbRow { s: string[]; v?: string; c?: number; g?: 1 }
export interface WbResult {
    ref: string; ns: string; name: string; desc: string; k: number; exists: number; stop: number; max: number;
    ms: number; time: string; fp: number[]; dl: string; filter: number; rows: WbRow[];
}

/** What the page typed -> the pattern to read, or the error in words (as WBGlobalWatch's Query says it). */
export function prepareQuery(refIn: string, nsIn: string, maxIn: number, dlIn: string, defaultNs: string, nsList: string[] | undefined):
    { error: string; pattern?: undefined } | { error?: undefined; ref: string; ns: string; max: number; dl: string; pattern: Pattern } {
    const ref = String(refIn ?? '').trim();
    if (!ref) return { error: 'Type a global - for example ^mtemp(,400)' };
    const text = ref[0] === '^' ? ref : '^' + ref;              // mtemp(1  ->  ^mtemp(1
    const r = parsePattern(text);
    if (!r.ok) return { error: r.error };
    const dl = String(dlIn ?? '');
    if (filterPieces(r.pattern.filter).length && !dl) return { error: 'Choose a delimiter in Pieces to use $P (the value is split by it)' };
    let ns = String(nsIn ?? '').trim().toUpperCase();
    if (r.pattern.namespace !== undefined) ns = r.pattern.namespace.toUpperCase();
    if (!ns) ns = defaultNs.toUpperCase();
    if (!NS_RE.test(ns) || (nsList && nsList.length > 1 && !nsList.some(n => n.toUpperCase() === ns))) return { error: 'There is no namespace ' + ns };
    let max = Math.floor(Number(maxIn)) || 0;
    max = Math.min(50000, Math.max(1000, max));
    return { ref, ns, max, dl, pattern: r.pattern };
}

/** A read -> the result WBGlobalWatch's Query sends to the page. */
export function wbResult(q: { ref: string; ns: string; max: number; dl: string; pattern: Pattern }, res: QueryResult, ms: number): WbResult {
    const rows: WbRow[] = res.rows.map(r => {
        const row: WbRow = { s: r.subs.map(x => x.t + x.v) };
        if (r.value === null) row.g = 1;
        else {
            row.v = r.value;
            if (r.valueCut) row.c = r.valueLength ?? r.value.length;
        }
        return row;
    });
    const fp = filterPieces(q.pattern.filter);
    return {
        ref: q.ref, ns: q.ns, name: q.pattern.name, desc: describePattern(q.pattern), k: q.pattern.slots.length,
        exists: res.exists ? 1 : 0, stop: res.stop ?? (res.truncated ? 1 : res.scanLimit ? 2 : 0), max: q.max,
        ms: Math.round(ms), time: new Date().toTimeString().slice(0, 8), fp, dl: q.dl, filter: q.pattern.filter ? 1 : 0, rows
    };
}

class InspectorTab {
    panel: vscode.WebviewPanel;
    private client?: WatchClient;
    private gen = 0;
    private ready = false;
    private queue: any[] = [];
    private status: 'connecting' | 'connected' | 'disconnected' = 'connecting';
    private err = '';
    private user = '';
    private pass = '';
    private passSource: 'settings' | 'secret' | 'manual' | 'none' = 'none';
    private home = '';
    private nsList: string[] = [];

    constructor(private readonly ctx: vscode.ExtensionContext, private readonly deps: InspectorDeps,
                readonly serverId: string, private readonly label: string, private readonly host: string,
                private readonly encoding: string, private readonly onGone: () => void) {
        this.panel = vscode.window.createWebviewPanel('iris-terminal.globalInspector', `Global Watch · ${label}`, vscode.ViewColumn.Active,
            { enableScripts: true, retainContextWhenHidden: true });
        const nonce = crypto.randomBytes(16).toString('hex');
        this.panel.webview.html = GLOBAL_INSPECTOR_HTML.split('{{NONCE}}').join(nonce).split('{{CSP}}').join(this.panel.webview.cspSource);
        this.panel.webview.onDidReceiveMessage(m => { void this.onMessage(m); });
        this.panel.onDidDispose(() => { this.end(); this.onGone(); });
    }

    private post(m: any) { if (this.ready) void this.panel.webview.postMessage(m); else this.queue.push(m); }
    private connState(type: 'init' | 'conn') {
        return { type, server: this.label, status: this.status, err: this.err, home: this.home, nsList: this.nsList };
    }

    private async onMessage(m: any) {
        switch (m?.type) {
            case 'ready':
                this.ready = true;
                void this.panel.webview.postMessage(this.connState('init'));
                { const q = this.queue; this.queue = []; q.forEach(x => void this.panel.webview.postMessage(x)); }
                return;
            case 'query': await this.query(m); return;
            case 'copy':
                await vscode.env.clipboard.writeText(String(m.text ?? ''));
                vscode.window.setStatusBarMessage('$(check) Copied', 1500);
                return;
            case 'json':
                await vscode.commands.executeCommand('iris-terminal.inspectJson', { server: this.label, title: String(m.title ?? ''), json: String(m.json ?? 'null') });
                return;
            case 'nodeJson': {
                // a node (and everything below it) in the Global viewer - the window Global Watch's Node as JSON opens
                const subs = Array.isArray(m.subs) ? m.subs.filter((x: any) => typeof x === 'string' && /^[ns]/.test(x)).map((x: string) => ({ t: x[0], v: x.slice(1) })) : [];
                const name = String(m.name ?? '');
                if (!/^%?[A-Za-z][A-Za-z0-9.]*$/.test(name)) return;
                await vscode.commands.executeCommand('iris-terminal.globalJson.showNode', {
                    serverId: this.serverId, namespace: String(m.ns ?? '') || this.home, name, subs, encoding: this.encoding,
                    login: this.user && this.pass ? { user: this.user, password: this.pass } : undefined
                });
                return;
            }
            case 'reconnect': await this.connect(); return;
        }
    }

    private async query(m: any) {
        const tab = Number(m.tab), req = Number(m.req);
        const fail = (message: string) => this.post({ type: 'error', tab, req, message });
        const client = this.client;
        if (!client || this.status !== 'connected') return fail(`Not connected to ${this.label}` + (this.err ? ': ' + this.err : '') + ' - press Reconnect');
        const q = prepareQuery(m.ref, m.ns, m.max, m.dl, this.home, this.nsList);
        if (q.error !== undefined) return fail(q.error);
        const t0 = Date.now();
        try {
            const res = await client.query(q.pattern, q.ns, q.max, VALUE_LIMIT, q.dl || undefined, { levels: false });
            if (res.error) return fail(res.error);
            this.post({ type: 'show', tab, req, res: wbResult(q, res, Date.now() - t0) });
        } catch (e: any) {
            fail(e?.message || String(e));
        }
    }

    // ---- session -------------------------------------------------------------------------------
    /** Password: settings.json, then Secret Storage, then ask once (the same order the terminal and Global Watch use). */
    private async credentials(): Promise<void> {
        const entry = serverList()[this.serverId];
        this.user = entry?.username || this.user || '';
        if (entry?.password) { this.pass = entry.password; this.passSource = 'settings'; return; }
        if (this.pass) return;
        if (!this.user) { this.passSource = 'none'; return; }
        const key = this.deps.getSecretKey(this.serverId, this.user);
        const stored = (await this.ctx.secrets.get(key)) || '';
        if (stored) { this.pass = stored; this.passSource = 'secret'; return; }
        const entered = await vscode.window.showInputBox({ prompt: `Password for ${this.user}@${this.serverId} (Global Watch)`, password: true, ignoreFocusOut: true });
        if (!entered) throw new Error('No password entered');
        this.pass = entered; this.passSource = 'manual';
        const remember = await vscode.window.showQuickPick(['Yes', 'No'], { placeHolder: 'Remember this password securely (VS Code Secret Storage)?' });
        if (remember === 'Yes') { await this.ctx.secrets.store(key, entered); this.passSource = 'secret'; }
    }

    async connect() {
        this.drop();
        const gen = ++this.gen;
        this.status = 'connecting'; this.err = '';
        this.post(this.connState('conn'));
        let client: WatchClient | undefined;
        try {
            await this.credentials();
            if (gen !== this.gen) return;
            client = new WatchClient({
                host: this.host, port: this.deps.getPort(), user: this.user, pass: this.pass, encoding: this.encoding,
                sslMode: this.deps.getSslMode(), rejectUnauthorized: this.deps.getRejectUnauthorized()
            });
            this.client = client;
            const mine = client;
            mine.on('status', (s: string) => {
                if (s !== 'closed' || this.client !== mine || gen !== this.gen) return;
                this.client = undefined;
                this.status = 'disconnected';
                this.err = mine.closeReason || 'The connection was lost';
                this.post(this.connState('conn'));
            });
            await mine.connect();
            if (gen !== this.gen) { mine.close(); return; }
            this.status = 'connected';
            this.home = mine.defaultNs;
            if (!this.nsList.length) this.nsList = [mine.defaultNs];
            this.post(this.connState('conn'));
            try {
                const list = await mine.listNamespaces();
                if (gen !== this.gen) return;
                if (list.length) this.nsList = list;
            } catch { /* keep the default namespace */ }
            this.post(this.connState('conn'));
        } catch (e: any) {
            if (gen !== this.gen) return;
            client?.close();
            this.client = undefined;
            this.status = 'disconnected';
            let msg: string = e?.message || String(e);
            if (/^Login failed/.test(msg) && this.passSource === 'secret') {
                await this.ctx.secrets.delete(this.deps.getSecretKey(this.serverId, this.user));
                this.pass = '';
                msg += ' - the stored password was cleared; press Reconnect to enter it again';
            } else if (/^Login failed/.test(msg)) this.pass = '';
            this.err = msg;
            this.post(this.connState('conn'));
        }
    }

    private drop() {
        if (this.client) { const c = this.client; this.client = undefined; c.removeAllListeners(); c.close('closed'); }
    }
    /** The tab is closing: end the hidden session. */
    end() { this.gen++; this.drop(); }
}

export class InspectorManager implements vscode.Disposable {
    private tabs = new Map<string, InspectorTab>();
    constructor(private readonly ctx: vscode.ExtensionContext, private readonly deps: InspectorDeps) {}

    dispose() { for (const t of this.tabs.values()) t.end(); this.tabs.clear(); }

    /** Open Data Inspector - Global Watch: pick a server, its encoding, open its tab (or bring it to the front). */
    async open() {
        const servers = serverList();
        const names = Object.keys(servers);
        if (!names.length) { void vscode.window.showWarningMessage('IRIS Global Watch: no servers are configured (intersystems.servers).'); return; }
        const t = this.deps.activeTerminalServer();
        const preferred = t && servers[t] ? t : undefined;
        const ordered = preferred ? [preferred, ...names.filter(n => n !== preferred)] : names;
        type Item = vscode.QuickPickItem & { id: string };
        const items: Item[] = ordered.map(n => {
            const e = servers[n];
            const display = e?.description && String(e.description).trim() !== '' ? String(e.description) : n;
            const notes = [n === preferred ? 'current' : '', this.tabs.has(n) ? 'open' : ''].filter(Boolean).join(' · ');
            return { label: `$(server) ${display}`, description: [e?.webServer?.host || e?.host || '', notes].filter(Boolean).join('  ·  '), detail: n, id: n };
        });
        const sel = await vscode.window.showQuickPick(items, { title: 'IRIS: Open Data Inspector - Global Watch', placeHolder: 'Open Global Watch on which IRIS server?' });
        if (!sel) return;
        const serverId = sel.id;
        const open = this.tabs.get(serverId);
        if (open) { open.panel.reveal(); return; }

        const last = this.ctx.globalState.get<string>(ENCODING_KEY + serverId);
        const encItems = [
            { label: 'Hebrew (Windows-1255)', description: 'Cache servers', detail: 'windows1255' },
            { label: 'UTF-8', description: 'IRIS servers', detail: 'utf8' }
        ];
        if (last === 'utf8') encItems.reverse();
        const enc = await vscode.window.showQuickPick(encItems, { placeHolder: `Select encoding for ${serverId}` });
        if (!enc) return;
        await this.ctx.globalState.update(ENCODING_KEY + serverId, enc.detail);

        const entry = servers[serverId];
        let host: string = entry?.webServer?.host || entry?.host || '';
        if (!host) {
            host = (await vscode.window.showInputBox({ prompt: `Host of ${serverId}`, ignoreFocusOut: true })) || '';
            if (!host) return;
        }
        const label = sel.label.replace('$(server) ', '');
        const tab = new InspectorTab(this.ctx, this.deps, serverId, label, host, enc.detail, () => { if (this.tabs.get(serverId) === tab) this.tabs.delete(serverId); });
        this.tabs.set(serverId, tab);
        await tab.connect();
    }
}

export function registerGlobalInspector(context: vscode.ExtensionContext, deps: InspectorDeps): vscode.Disposable[] {
    const mgr = new InspectorManager(context, deps);
    // "^ Global Watch" on the left of the status bar: opens this tab (asks the server and the encoding)
    const item = vscode.window.createStatusBarItem('iris-terminal.globalInspectorStatus', vscode.StatusBarAlignment.Left, 100);
    item.name = 'IRIS Global Watch';
    item.text = '^ Global Watch';
    item.tooltip = 'IRIS: Open Data Inspector - Global Watch (the WB Global Watch screen)';
    item.command = 'iris-terminal.openGlobalInspector';
    if (vscode.workspace.getConfiguration('iris-terminal').get<boolean>('globalWatch.statusBar', true)) item.show();
    const cfg = vscode.workspace.onDidChangeConfiguration(e => {
        if (!e.affectsConfiguration('iris-terminal.globalWatch.statusBar')) return;
        if (vscode.workspace.getConfiguration('iris-terminal').get<boolean>('globalWatch.statusBar', true)) item.show(); else item.hide();
    });
    return [mgr, item, cfg, vscode.commands.registerCommand('iris-terminal.openGlobalInspector', () => mgr.open())];
}
