// Manage Locks: one editor tab per server, each with its own hidden IRIS session (the same kind Global Watch uses).
// The tab shows the lock table (read in %SYS), removes locks, refreshes on a timer if asked, and shows a read-only
// view of what the hidden session ran. Closing the tab (or "Close session") ends the session.

import * as vscode from 'vscode';
import * as crypto from 'crypto';
import { WatchClient, WatchSslMode } from './watchClient';
import { LOCKS_HTML } from './locksHtml';
import { LockRow, buildListLocksProgram, buildRemoveAllProgram, buildRemoveLockProgram, parseLockList, parseRemove, sameLock } from './locks';
import { resolveEditorServer, ObjectScriptConn } from './editorServer';

export interface LocksDeps {
    getSslMode(): WatchSslMode;
    getRejectUnauthorized(): boolean;
    getPort(): number;
    getSecretKey(serverId: string, user: string): string;
    /** The server of the active IRIS terminal, if one is focused (offered first). */
    activeTerminalServer(): string | undefined;
}

const ENCODING_KEY = 'iris-terminal.globalWatchEncoding:';     // shared with Global Watch: asked once per server
const PREFS_KEY = 'iris-terminal.locks:';
const USER_KEY = 'iris-terminal.locksUser:';          // the user chosen last for a server ('' = the server's own)
const USERS_KEY = 'iris-terminal.locksUsers:';        // other users signed in with there before
/** Passwords of "another user" logins: in memory only, until VS Code closes. */
const typedPasswords = new Map<string, string>();
const pwKey = (serverId: string, user: string) => `${serverId}|${user}`.toLowerCase();

interface LogLine { time: string; kind: 'in' | 'out' | 'ok' | 'err'; text: string }
const now = () => new Date().toLocaleTimeString([], { hour12: false });
const short = (s: string, n = 60) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

function serverList(): Record<string, any> {
    const config = vscode.workspace.getConfiguration();
    return config.get('intersystems.servers') || config.get('interSystems.servers') || {};
}

class LocksTab {
    panel: vscode.WebviewPanel;
    private client?: WatchClient;
    private gen = 0;
    private ready = false;
    private queue: any[] = [];
    private status: 'connecting' | 'connected' | 'disconnected' = 'connecting';
    private err = '';
    private user = '';
    private pass = '';
    private passSource: 'settings' | 'secret' | 'manual' | 'memory' | 'none' = 'none';
    /** Signed in as another user than the server's own (undefined = the server's username from settings). */
    private altUser?: string;
    private shownColumns = false;
    private auto = false;
    private secs = 10;
    private timer?: NodeJS.Timeout;
    private nextAt?: number;
    private refreshing = false;
    private updated = '';
    private query = '';
    private rows: LockRow[] = [];
    private busy: Promise<unknown> = Promise.resolve();

    constructor(private readonly ctx: vscode.ExtensionContext, private readonly deps: LocksDeps,
                readonly serverId: string, private readonly label: string, private readonly host: string,
                private readonly encoding: string, private readonly onGone: () => void) {
        const prefs = ctx.globalState.get<{ auto?: boolean; secs?: number }>(PREFS_KEY + serverId) ?? {};
        this.auto = !!prefs.auto;
        this.secs = Math.min(3600, Math.max(1, Math.floor(Number(prefs.secs)) || 10));
        this.altUser = ctx.globalState.get<string>(USER_KEY + serverId) || undefined;
        this.panel = vscode.window.createWebviewPanel('iris-terminal.locks', `Locks · ${label}`, vscode.ViewColumn.Active,
            { enableScripts: true, retainContextWhenHidden: true });
        const nonce = crypto.randomBytes(16).toString('hex');
        this.panel.webview.html = LOCKS_HTML.split('{{NONCE}}').join(nonce).split('{{CSP}}').join(this.panel.webview.cspSource);
        this.panel.webview.onDidReceiveMessage(m => { void this.onMessage(m); });
        this.panel.onDidDispose(() => { this.end(); this.onGone(); });
    }

    // ---- page ----------------------------------------------------------------------------------
    private post(m: any) { if (this.ready) void this.panel.webview.postMessage(m); else this.queue.push(m); }
    private pushState() {
        this.post({ type: 'state', state: {
            server: this.label, user: this.user, other: !!this.altUser, status: this.status, err: this.err, auto: this.auto, secs: this.secs,
            nextAt: this.nextAt, refreshing: this.refreshing, updated: this.updated, query: this.query
        } });
    }
    private log(kind: LogLine['kind'], text: string) { this.post({ type: 'log', lines: [{ time: now(), kind, text }] }); }
    private toast(kind: 'ok' | 'err' | 'warn', text: string) { this.post({ type: 'toast', kind, text }); }
    private savePrefs() { void this.ctx.globalState.update(PREFS_KEY + this.serverId, { auto: this.auto, secs: this.secs }); }

    private async onMessage(m: any) {
        switch (m?.type) {
            case 'ready':
                this.ready = true;
                { const q = this.queue; this.queue = []; q.forEach(x => void this.panel.webview.postMessage(x)); }
                this.pushState();
                return;
            case 'refresh': await this.refresh(); return;
            case 'setAuto':
                this.auto = !!m.auto; this.savePrefs();
                if (this.auto) this.schedule(); else { this.clearTimer(); }
                this.pushState();
                return;
            case 'setSecs':
                this.secs = Math.min(3600, Math.max(1, Math.floor(Number(m.secs)) || 10)); this.savePrefs();
                if (this.auto && !this.refreshing) this.schedule();
                this.pushState();
                return;
            case 'remove': await this.remove(m.lock); return;
            case 'removeAll': await this.removeAll(String(m.pid ?? '')); return;
            case 'copy':
                await vscode.env.clipboard.writeText(String(m.text ?? ''));
                vscode.window.setStatusBarMessage('$(check) Copied', 1500);
                return;
            case 'reconnect': await this.connect(); return;
            case 'switchUser': await this.switchUser(); return;
            case 'close': this.panel.dispose(); return;          // ends the session too (onDidDispose)
        }
    }

    // ---- session -------------------------------------------------------------------------------
    /** Password: settings.json, then Secret Storage, then ask once (same order the terminal and Global Watch use). */
    private async credentials(): Promise<void> {
        if (this.altUser) {
            // another user: the password typed for it this VS Code session, else ask
            this.user = this.altUser;
            const known = typedPasswords.get(pwKey(this.serverId, this.user));
            if (known) { this.pass = known; this.passSource = 'memory'; return; }
            const entered = await vscode.window.showInputBox({ prompt: `Password for ${this.user}@${this.serverId} (Manage Locks)`, password: true, ignoreFocusOut: true });
            if (!entered) throw new Error('No password entered');
            typedPasswords.set(pwKey(this.serverId, this.user), entered);
            this.pass = entered; this.passSource = 'memory';
            return;
        }
        const entry = serverList()[this.serverId];
        this.user = entry?.username || this.user || '';
        if (entry?.password) { this.pass = entry.password; this.passSource = 'settings'; return; }
        if (this.pass && this.passSource !== 'memory') return;
        if (!this.user) { this.passSource = 'none'; return; }
        const key = this.deps.getSecretKey(this.serverId, this.user);
        const stored = (await this.ctx.secrets.get(key)) || '';
        if (stored) { this.pass = stored; this.passSource = 'secret'; return; }
        const entered = await vscode.window.showInputBox({ prompt: `Password for ${this.user}@${this.serverId} (Manage Locks)`, password: true, ignoreFocusOut: true });
        if (!entered) throw new Error('No password entered');
        this.pass = entered; this.passSource = 'manual';
        const remember = await vscode.window.showQuickPick(['Yes', 'No'], { placeHolder: 'Remember this password securely (VS Code Secret Storage)?' });
        if (remember === 'Yes') { await this.ctx.secrets.store(key, entered); this.passSource = 'secret'; }
    }

    /** Switch user... on the page: the server's own user, one signed in with before, or another one. Reconnects. */
    private async switchUser() {
        const entry = serverList()[this.serverId];
        const own: string = entry?.username || '';
        const used = (this.ctx.globalState.get<string[]>(USERS_KEY + this.serverId) ?? []).filter(u => u.toLowerCase() !== own.toLowerCase());
        type Item = vscode.QuickPickItem & { user?: string; other?: boolean };
        const cur = this.altUser;
        const items: Item[] = [{ label: `$(server) ${own || 'the server user'}`, description: "the server's user" + (!cur ? ' \u00b7 current' : ''), user: undefined }];
        for (const u of used) items.push({ label: `$(account) ${u}`, description: 'signed in with before' + (cur === u ? ' \u00b7 current' : ''), user: u });
        items.push({ label: '$(add) Sign in as another user...', other: true });
        const pick = await vscode.window.showQuickPick(items, { title: `Manage Locks - ${this.label}`, placeHolder: 'Sign in as which user?' });
        if (!pick) return;
        let user = pick.user;
        if (pick.other) {
            user = (await vscode.window.showInputBox({ prompt: `Username on ${this.serverId}`, ignoreFocusOut: true, validateInput: v => v.trim() ? undefined : 'Enter a username' }))?.trim();
            if (!user) return;
            const pw = await vscode.window.showInputBox({ prompt: `Password for ${user}@${this.serverId}`, password: true, ignoreFocusOut: true });
            if (!pw) return;
            typedPasswords.set(pwKey(this.serverId, user), pw);
        }
        if (user && own && user.toLowerCase() === own.toLowerCase()) user = undefined;     // that is the server's own user
        if (user) await this.ctx.globalState.update(USERS_KEY + this.serverId, [user, ...used.filter(u => u.toLowerCase() !== user!.toLowerCase())].slice(0, 10));
        this.altUser = user;
        await this.ctx.globalState.update(USER_KEY + this.serverId, user ?? '');
        this.pass = '';
        this.log('in', `> switch user to ${user ?? own ?? '(server user)'}`);
        await this.connect();
    }

    async connect(retried = false) {
        this.drop();
        const gen = ++this.gen;
        this.status = 'connecting'; this.err = ''; this.shownColumns = false;
        this.pushState();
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
            mine.on('raw', (text: string) => { if (this.client === mine) this.post({ type: 'raw', text }); });
            mine.on('status', (s: string) => {
                if (s !== 'closed' || this.client !== mine || gen !== this.gen) return;
                this.client = undefined;
                this.clearTimer();
                this.status = 'disconnected'; this.refreshing = false;
                this.err = mine.closeReason || 'The connection was lost';
                this.log('err', 'Session closed: ' + this.err);
                this.pushState();
            });
            this.log('in', `> connect ${this.host} as ${this.user || '(no user)'}`);
            await mine.connect();
            if (gen !== this.gen) { mine.close(); return; }
            this.status = 'connected';
            this.log('out', `  connected (namespace ${mine.defaultNs}); locks are read in %SYS`);
            this.pushState();
            await this.refresh();
        } catch (e: any) {
            if (gen !== this.gen) return;
            client?.close();
            this.client = undefined;
            this.status = 'disconnected';
            let msg: string = e?.message || String(e);
            // a rejected password that was typed (it may have changed - some rotate every few hours): ask again now
            if (/^Login failed/.test(msg) && !retried && (this.passSource === 'memory' || this.passSource === 'manual' || this.passSource === 'secret')) {
                if (this.passSource === 'secret') await this.ctx.secrets.delete(this.deps.getSecretKey(this.serverId, this.user));
                typedPasswords.delete(pwKey(this.serverId, this.user));
                this.pass = '';
                this.log('err', `  the password of ${this.user} was rejected`);
                const pw = await vscode.window.showInputBox({ prompt: `The password of ${this.user}@${this.serverId} was rejected. Enter the current one`, password: true, ignoreFocusOut: true });
                if (pw && gen === this.gen) {
                    if (this.altUser) typedPasswords.set(pwKey(this.serverId, this.user), pw);
                    this.pass = pw;
                    this.passSource = this.altUser ? 'memory' : 'manual';
                    await this.connect(true);
                    return;
                }
            }
            if (/^Login failed/.test(msg) && this.passSource === 'secret') {
                await this.ctx.secrets.delete(this.deps.getSecretKey(this.serverId, this.user));
                this.pass = '';
                msg += ' - the stored password was cleared; press Reconnect to enter it again';
            } else if (/^Login failed/.test(msg)) this.pass = '';
            this.err = msg;
            this.log('err', '  ' + msg);
            this.pushState();
        }
    }

    private drop() {
        this.clearTimer();
        if (this.client) { const c = this.client; this.client = undefined; c.removeAllListeners(); c.close('closed'); }
    }

    /** The tab is closing: end the hidden session. */
    end() { this.gen++; this.drop(); }

    private clearTimer() { if (this.timer) clearTimeout(this.timer); this.timer = undefined; this.nextAt = undefined; }
    /** Starts the count again from the full interval (also after every Refresh). */
    private schedule() {
        this.clearTimer();
        if (!this.auto || this.status !== 'connected') return;
        this.nextAt = Date.now() + this.secs * 1000;
        this.timer = setTimeout(() => { void this.refresh(); }, this.secs * 1000);
    }

    /** One request at a time (a remove waits for a running refresh and the other way round). */
    private serial<T>(job: () => Promise<T>): Promise<T> {
        const run = this.busy.then(job, job);
        this.busy = run.catch(() => undefined);
        return run;
    }

    async refresh(): Promise<LockRow[] | undefined> {
        return this.serial(async () => {
            const client = this.client;
            if (!client || this.status !== 'connected') return undefined;
            this.clearTimer();
            this.refreshing = true;
            this.pushState();
            this.log('in', '> list locks      %SYS.LockQuery:' + (this.query || 'WebList'));
            try {
                const payload = await client.request(id => buildListLocksProgram(id));
                const list = parseLockList(payload, this.lastId(payload), this.encoding);
                if (list.error) {
                    this.log('err', '  ' + list.error);
                    this.post({ type: 'locks', rows: [], error: 'Could not read the lock table: ' + list.error });
                    return undefined;
                }
                if (!this.shownColumns) {
                    // once per connection: what the server's query returned, as it returned it (to see what is in Owner)
                    this.shownColumns = true;
                    this.log('out', `  columns (${list.query}): ${list.columns.join(', ')}`);
                    if (list.rows[0]) this.log('out', '  first row: ' + list.columns.map(c => `${c}=${JSON.stringify(list.rows[0].raw[c] ?? '')}`).join(', '));
                }
                this.rows = list.rows;
                this.query = list.query;
                this.updated = now();
                this.log('out', `  ${list.rows.length} lock${list.rows.length === 1 ? '' : 's'}`);
                this.post({ type: 'locks', rows: this.rows.map(r => ({ ...r, raw: undefined })) });
                return list.rows;
            } catch (e: any) {
                this.log('err', '  ' + (e?.message || e));
                return undefined;
            } finally {
                this.refreshing = false;
                this.schedule();
                this.pushState();
            }
        });
    }

    /** The request id inside a payload (the parsers need it to find the frame's end markers). */
    private lastId(payload: string): number {
        const m = /@@WS(\d+)(E\||X\|)/.exec(payload);
        return m ? Number(m[1]) : -1;
    }

    private validLock(l: any): LockRow | undefined {
        if (!l || typeof l.key !== 'string' || !l.key || (l.keyType !== 0 && l.keyType !== 1)) return undefined;
        return this.rows.find(r => r.key === l.key && r.owner === l.owner && r.reference === l.reference) ?? undefined;
    }

    async remove(lockIn: any) {
        const lock = this.validLock(lockIn);
        if (!lock) { this.toast('warn', 'That lock is no longer in the list - refresh and try again'); return; }
        const client = this.client;
        if (!client || this.status !== 'connected') { this.toast('err', 'Not connected'); return; }
        const what = `${short(lock.reference)} (process ${lock.pid || lock.owner})`;
        const res = await this.serial(async () => {
            this.log('in', `> remove lock     ##class(SYS.Lock).DeleteOneLock(${JSON.stringify(lock.key)}, ${lock.pid || '""'}, ${lock.keyType})   ; ${lock.reference}`);
            try {
                const payload = await client.request(id => buildRemoveLockProgram(id, lock.key, lock.keyType, lock.pid));
                const r = parseRemove(payload, this.lastId(payload), this.encoding);
                this.log(r.error ? 'err' : r.result === '1' ? 'ok' : 'out', '  ' + (r.error ?? (r.result === '1' ? 'removed' : 'returned ' + (r.result || '(nothing)'))));
                return r;
            } catch (e: any) {
                const msg = e?.message || String(e);
                this.log('err', '  ' + msg);
                return { result: '', error: msg };
            }
        });
        if (res.error) { this.toast('err', `Could not remove lock ${what}: ${res.error}`); return; }
        const after = await this.refresh();
        const still = after?.some(r => sameLock(r, lock));
        if (after && !still) this.toast('ok', `Lock ${what} removed`);
        else if (res.result !== '1') this.toast('err', `Lock ${what} was not removed (the server returned ${res.result || 'nothing'})`);
        else this.toast('warn', `Lock ${what} was removed, but it is listed again - the process may have locked it again`);
    }

    async removeAll(pid: string) {
        if (!/^\d+$/.test(pid)) { this.toast('warn', 'Only locks of a local process can be removed this way'); return; }
        const client = this.client;
        if (!client || this.status !== 'connected') { this.toast('err', 'Not connected'); return; }
        const before = this.rows.filter(r => r.pid === pid).length;
        const res = await this.serial(async () => {
            this.log('in', `> remove all      ##class(SYS.Lock).DeleteAllLocks(${pid})`);
            try {
                const payload = await client.request(id => buildRemoveAllProgram(id, pid));
                const r = parseRemove(payload, this.lastId(payload), this.encoding);
                if (r.result) r.error = r.result;             // an error status comes back as its text
                this.log(r.error ? 'err' : 'ok', '  ' + (r.error ?? 'done'));
                return r;
            } catch (e: any) {
                const msg = e?.message || String(e);
                this.log('err', '  ' + msg);
                return { result: '', error: msg };
            }
        });
        if (res.error) { this.toast('err', `Could not remove the locks of process ${pid}: ${res.error}`); return; }
        const after = await this.refresh();
        const left = after ? after.filter(r => r.pid === pid).length : undefined;
        if (left === undefined) this.toast('warn', `Locks of process ${pid} removed; the list could not be read again`);
        else if (left === 0) this.toast('ok', `${before === 1 ? '1 lock' : before + ' locks'} of process ${pid} removed`);
        else this.toast('warn', `${Math.max(0, before - left)} of ${before} locks of process ${pid} removed; ${left} still listed`);
    }
}

export class LocksManager implements vscode.Disposable {
    private tabs = new Map<string, LocksTab>();
    constructor(private readonly ctx: vscode.ExtensionContext, private readonly deps: LocksDeps) {}

    dispose() { for (const t of this.tabs.values()) t.end(); this.tabs.clear(); }

    /** IRIS: Manage Locks - pick a server (the active terminal's or editor's first), open its Locks tab. */
    async open() {
        const servers = serverList();
        const names = Object.keys(servers);
        if (!names.length) { void vscode.window.showWarningMessage('IRIS Manage Locks: no servers are configured (intersystems.servers).'); return; }
        const preferred = this.preferredServer(servers);
        const ordered = preferred ? [preferred, ...names.filter(n => n !== preferred)] : names;
        type Item = vscode.QuickPickItem & { id: string };
        const items: Item[] = ordered.map(n => {
            const e = servers[n];
            const display = e?.description && String(e.description).trim() !== '' ? String(e.description) : n;
            const notes = [n === preferred ? 'current' : '', this.tabs.has(n) ? 'open' : ''].filter(Boolean).join(' · ');
            return { label: `$(server) ${display}`, description: [e?.webServer?.host || e?.host || '', notes].filter(Boolean).join('  ·  '), detail: n, id: n };
        });
        const sel = await vscode.window.showQuickPick(items, { title: 'IRIS: Manage Locks', placeHolder: 'Manage the locks of which IRIS server?' });
        if (!sel) return;
        const serverId = sel.id;
        const open = this.tabs.get(serverId);
        if (open) { open.panel.reveal(); return; }

        const entry = servers[serverId];
        let encoding = this.ctx.globalState.get<string>(ENCODING_KEY + serverId);
        if (encoding !== 'utf8' && encoding !== 'windows1255') {
            const encItems = [
                { label: 'Hebrew (Windows-1255)', description: 'Cache servers', detail: 'windows1255' },
                { label: 'UTF-8', description: 'IRIS servers', detail: 'utf8' }
            ];
            const enc = await vscode.window.showQuickPick(encItems, { placeHolder: `Select encoding for ${serverId}` });
            if (!enc) return;
            encoding = enc.detail;
            await this.ctx.globalState.update(ENCODING_KEY + serverId, encoding);
        }
        let host: string = entry?.webServer?.host || entry?.host || '';
        if (!host) {
            host = (await vscode.window.showInputBox({ prompt: `Host of ${serverId}`, ignoreFocusOut: true })) || '';
            if (!host) return;
        }
        const label = sel.label.replace('$(server) ', '');
        const tab = new LocksTab(this.ctx, this.deps, serverId, label, host, encoding!, () => { if (this.tabs.get(serverId) === tab) this.tabs.delete(serverId); });
        this.tabs.set(serverId, tab);
        await tab.connect();
    }

    private preferredServer(servers: Record<string, any>): string | undefined {
        const t = this.deps.activeTerminalServer();
        if (t && servers[t]) return t;
        const ed = vscode.window.activeTextEditor;
        if (!ed) return undefined;
        const uri = ed.document.uri;
        const conn = vscode.workspace.getConfiguration('objectscript', uri).get<ObjectScriptConn>('conn');
        const where = resolveEditorServer({ scheme: uri.scheme, authority: uri.authority, query: uri.query }, conn, servers);
        return where.serverId && servers[where.serverId] ? where.serverId : undefined;
    }
}

export function registerLocks(context: vscode.ExtensionContext, deps: LocksDeps): vscode.Disposable[] {
    const mgr = new LocksManager(context, deps);
    return [mgr, vscode.commands.registerCommand('iris-terminal.manageLocks', () => mgr.open())];
}
