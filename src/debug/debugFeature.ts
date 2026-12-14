// The VS Code side of the IRIS Terminal Bridge debugger: the "Debug" link's command, finding the server and
// signing in to its web API, starting the debug adapter (irisDebugSession.ts) and giving it what it needs from
// VS Code (documents, the log, the prompt when the program stops on an undefined variable).

import * as vscode from 'vscode';
import { DebugHost, IrisDebugSession, SessionTarget } from './irisDebugSession';
import { atelierLogin, atelierLogout, debugSocketUrl, normalizePrefix, WebServer } from './webLogin';
import { classNameOf, docNameOfText } from './classMap';
import { undefinedNameIn } from './consoleCommands';
import { buildInvocation, findSignatures } from '../methodRun';
import { ObjectScriptConn, resolveEditorServer } from '../editorServer';
import { docPath } from '../errorLinks';
import { closeValueBoxes, registerValueBox, showEditorField, showPanelBox, showTopValueBox, showValueBox, ValueBoxRequest } from './valueBox';
import { noteDebugNamespace, registerDebugTerminal } from './debugTerminal';

export const DEBUG_TYPE = 'iris-terminal';
export const DEBUG_LENS_ENABLED_KEY = 'iris-terminal.debug.lens.enabled';
const UPSTREAM_ID = 'intersystems-community.vscode-objectscript';
const UPSTREAM_LENS_KEY = 'objectscript.debug.debugThisMethod';
const LENS_HINT_KEY = 'iris-terminal.debug.lensHintShown';
const LAST_ARGS_KEY = 'iris-terminal.debug.lastArgs';

export interface DebugDeps {
    /** the key Terminal Bridge keeps a server password under in Secret Storage */
    getSecretKey(serverId: string, user: string): string;
    getRejectUnauthorized(): boolean;
    /** the login of an open IRIS terminal of this server, when there is one (its password may only be in memory) */
    terminalLogin(serverId: string): { user: string; password: string } | undefined;
}

interface Resolved {
    serverId: string;
    namespace: string;
    web: WebServer;
    cookie: string;
    authorization?: string;
    apiVersion: number;
    /** the document the session was started from, when known */
    docUri?: vscode.Uri;
}

let channel: vscode.OutputChannel | undefined;
/** passwords typed in this VS Code session, by server|user */
const typedPasswords = new Map<string, string>();
/** what each running debug session is connected to, by vscode.DebugSession.id */
const live = new Map<string, Resolved>();

function log(text: string) {
    if (!channel) channel = vscode.window.createOutputChannel('IRIS Debug');
    const now = new Date();
    const stamp = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}.${String(now.getMilliseconds()).padStart(3, '0')}`;
    channel.appendLine(`${stamp}  ${text}`);
}

function setting<T>(key: string, fallback: T): T {
    return vscode.workspace.getConfiguration().get<T>(key, fallback);
}

function serverList(): Record<string, any> {
    const config = vscode.workspace.getConfiguration();
    return config.get('intersystems.servers') || config.get('interSystems.servers') || {};
}

function isIsfs(uri: vscode.Uri): boolean {
    return /^isfs/i.test(uri.scheme);
}

/** A source path as VS Code hands it to a debug adapter: a file path, or a whole URI for a server-side document. */
function sourceToUri(sourcePath: string): vscode.Uri {
    return /^[A-Za-z][A-Za-z0-9+.-]+:\/\//.test(sourcePath) ? vscode.Uri.parse(sourcePath) : vscode.Uri.file(sourcePath);
}

function uriToSource(uri: vscode.Uri): string {
    return uri.scheme === 'file' ? uri.fsPath : uri.toString();
}

async function readText(uri: vscode.Uri): Promise<string> {
    const open = vscode.workspace.textDocuments.find(d => d.uri.toString() === uri.toString());
    if (open) return open.getText();
    const bytes = await vscode.workspace.fs.readFile(uri);
    return Buffer.from(bytes).toString('utf8');
}

function editorServerOf(uri: vscode.Uri) {
    const conn = vscode.workspace.getConfiguration('objectscript', uri).get<ObjectScriptConn>('conn');
    return resolveEditorServer({ scheme: uri.scheme, authority: uri.authority, query: uri.query }, conn, serverList());
}

async function upstreamApi(): Promise<any | undefined> {
    const ext = vscode.extensions.getExtension(UPSTREAM_ID);
    if (!ext) return undefined;
    try { return ext.isActive ? ext.exports : await ext.activate(); } catch { return undefined; }
}

/**
 * The password the InterSystems Server Manager keeps for a server. The InterSystems extension does not hand a stored
 * password to other extensions; each one asks Server Manager's sign-in provider itself. `silent` only succeeds once
 * the user has allowed this extension to use that sign-in; without it VS Code asks for that permission (once), and
 * Server Manager asks for the password itself when it has none.
 */
async function serverManagerPassword(serverName: string, username: string, silent: boolean): Promise<string | undefined> {
    const ext = vscode.extensions.getExtension('intersystems-community.servermanager');
    if (!ext) return undefined;
    try {
        const api = ext.isActive ? ext.exports : await ext.activate();
        let account: any = api?.getAccount?.({ name: serverName, username });
        if (!account?.id) account = { id: `${serverName}/${username}`, label: `${username} on ${serverName}` };
        const options = (silent ? { silent: true, account } : { createIfNone: true, account }) as vscode.AuthenticationGetSessionOptions;
        const session = await vscode.authentication.getSession('intersystems-server-credentials', [serverName, username], options);
        return session?.accessToken || undefined;
    } catch (e: any) {
        if (!silent) log(`  Server Manager gave no password for ${username}@${serverName}: ${e?.message || e}`);
        return undefined;
    }
}

// ---- finding the server and signing in ----------------------------------------------------------------

/** The key of intersystems.servers as it is written there (server names in an isfs address are often lower case). */
function canonicalServer(name: string): string {
    if (!name) return name;
    const servers = serverList();
    if (Object.prototype.hasOwnProperty.call(servers, name)) return name;
    return Object.keys(servers).find(k => k.toLowerCase() === name.toLowerCase()) ?? name;
}

async function resolveTarget(context: vscode.ExtensionContext, deps: DebugDeps, config: vscode.DebugConfiguration,
    folder: vscode.WorkspaceFolder | undefined): Promise<Resolved> {
    let docUri: vscode.Uri | undefined;
    if (typeof config.docUri === 'string' && config.docUri) docUri = vscode.Uri.parse(config.docUri);
    else docUri = vscode.window.activeTextEditor?.document.uri ?? folder?.uri;

    let serverId: string = typeof config.server === 'string' ? canonicalServer(config.server) : '';
    let namespace: string = typeof config.namespace === 'string' ? config.namespace : '';
    let web: WebServer | undefined;
    let username = '';
    let password = '';
    let apiHint = 0;

    if (!serverId && docUri) {
        const r = editorServerOf(docUri);
        serverId = r.serverId ?? '';
        if (!namespace) namespace = r.namespace ?? '';
    }

    // 1) the server's own settings (intersystems.servers): address, user, and a password if one is written there
    const entry = serverId ? serverList()[serverId] : undefined;
    if (entry?.webServer?.host) {
        const scheme = entry.webServer.scheme === 'https' ? 'https' : 'http';
        web = {
            scheme, host: String(entry.webServer.host), port: Number(entry.webServer.port) || (scheme === 'https' ? 443 : 52773),
            pathPrefix: normalizePrefix(entry.webServer.pathPrefix)
        };
    }
    username = entry?.username || '';
    password = entry?.password || '';

    // 2) only when the settings do not say where the server is: ask the InterSystems extension for the address (local
    //    folders with objectscript.conn). Its synchronous call does not sign in - the asynchronous one can pop up the
    //    InterSystems sign-in, before the password the terminal already keeps was even looked at.
    if (!web && docUri) {
        const api = await upstreamApi();
        let s: any;
        try { s = api?.serverForUri?.(docUri); } catch { s = undefined; }
        if (s?.host && s?.port) {
            web = { scheme: s.scheme === 'https' ? 'https' : 'http', host: String(s.host), port: Number(s.port), pathPrefix: normalizePrefix(s.pathPrefix) };
            if (!username) username = s.username || '';
            if (!password) password = s.password || '';
            if (!serverId) serverId = canonicalServer(s.serverName || '');
            if (!namespace) namespace = s.namespace || '';
            if (typeof s.apiVersion === 'number') apiHint = s.apiVersion;
        }
    }

    if (!web) {
        throw new Error(serverId
            ? `IRIS Debug: the server "${serverId}" has no web server address (intersystems.servers > ${serverId} > webServer).`
            : 'IRIS Debug: this file is not tied to an IRIS server. Open it from a server-side (isfs) folder, or set "server" and "namespace" in the launch configuration.');
    }
    if (!namespace) throw new Error('IRIS Debug: could not tell which namespace to debug in. Set "namespace" in the launch configuration.');
    namespace = namespace.toUpperCase();
    if (!serverId) serverId = `${web.host}:${web.port}`;

    // 3) the password, from what the terminal already has, in this order: settings.json, a password typed for the
    //    debugger in this VS Code session, an open IRIS terminal of this server, the one the terminal keeps in Secret
    //    Storage, the InterSystems Server Manager (only if it gives it without asking). Asked only when all are empty.
    const terminal = deps.terminalLogin(serverId);
    if (!username && terminal) username = terminal.user;
    const pwKey = () => `${serverId}|${username}`.toLowerCase();
    let source = password ? 'settings.json' : '';
    const take = (value: string | undefined, from: string) => { if (!password && value) { password = value; source = from; } };
    const savedFor = async (user: string) => (await context.secrets.get(deps.getSecretKey(serverId, user))) || undefined;
    if (username) {
        take(typedPasswords.get(pwKey()), 'typed earlier in this VS Code session');
        if (terminal && terminal.user.toLowerCase() === username.toLowerCase()) take(terminal.password, 'the open IRIS terminal');
        if (!password) take(await savedFor(username), 'saved by the IRIS terminal');
        // the terminal saves it under the user name as written in the settings
        if (!password && entry?.username && entry.username !== username) take(await savedFor(entry.username), 'saved by the IRIS terminal');
        if (!password) take(await serverManagerPassword(serverId, username, true), 'InterSystems Server Manager');
    }
    let typedNow = false;

    const options = { rejectUnauthorized: deps.getRejectUnauthorized(), timeoutMs: 15000 };
    const ask = async (rejected: boolean): Promise<boolean> => {
        if (!username) {
            username = (await vscode.window.showInputBox({ title: `IRIS Debug: sign in to ${serverId}`, prompt: 'Username', ignoreFocusOut: true })) ?? '';
            if (!username) return false;
        }
        const typed = await vscode.window.showInputBox({
            title: rejected ? `IRIS Debug: the password for ${username} was rejected` : `IRIS Debug: sign in to ${serverId}`,
            prompt: `Password for ${username} on ${serverId}`,
            password: true, ignoreFocusOut: true
        });
        if (!typed) return false;
        password = typed;
        source = 'typed now';
        typedNow = true;
        typedPasswords.set(pwKey(), typed);
        return true;
    };

    if (!password && !(await ask(false))) throw new Error('IRIS Debug: not signed in (no password).');
    log(`Signing in to ${web.scheme}://${web.host}:${web.port}${web.pathPrefix}/api/atelier/ as ${username || '(no user)'}${source ? ' (password: ' + source + ')' : ''}`);
    let login = await atelierLogin(web, username, password, options);
    if (login.status === 401) {
        log(`  rejected (HTTP 401)${source ? ' - the password came from: ' + source : ''}`);
        typedPasswords.delete(pwKey());
        if (!(await ask(true))) throw new Error('IRIS Debug: not signed in.');
        login = await atelierLogin(web, username, password, options);
    }
    if (login.problem) throw new Error(`IRIS Debug: ${login.problem}`);
    if (typedNow && username) {
        // the terminal and the debugger share it: asked here, like the terminal asks (a message in the corner is missed)
        const remember = await vscode.window.showQuickPick(['Yes', 'No'], {
            placeHolder: `Remember this password for ${username}@${serverId} securely (VS Code Secret Storage)? The IRIS terminal uses it too.`,
            ignoreFocusOut: true
        });
        if (remember === 'Yes') {
            await context.secrets.store(deps.getSecretKey(serverId, entry?.username || username), password);
            log('  password saved (shared with the IRIS terminal)');
        }
    }
    const apiVersion = login.apiVersion || apiHint || 1;
    log(`  signed in: server ${login.serverVersion || '(version not told)'}, API level ${apiVersion}`);
    if (login.namespaces.length && !login.namespaces.includes(namespace)) {
        throw new Error(`IRIS Debug: ${username || 'this user'} has no access to the namespace ${namespace} on ${serverId}.`);
    }
    return {
        serverId, namespace, web, cookie: login.cookie, apiVersion, docUri,
        authorization: username ? 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64') : undefined
    };
}

// ---- what the adapter needs from VS Code ---------------------------------------------------------------

class VsHost implements DebugHost {
    public session: vscode.DebugSession | undefined;
    private sources = new Map<string, Promise<{ path?: string; text: string }>>();

    constructor(private readonly target: Resolved) { }

    log(text: string) { log(text); }

    traceOn() { return setting('iris-terminal.debug.trace', true); }

    async docForSource(sourcePath: string) {
        if (!sourcePath) return { problem: 'This breakpoint has no file.' };
        const uri = sourceToUri(sourcePath);
        const where = editorServerOf(uri);
        if (where.serverId && where.serverId.toLowerCase() !== this.target.serverId.toLowerCase()) {
            return { problem: `This file is on the server ${where.serverId}; the debug session is on ${this.target.serverId}.` };
        }
        let text: string;
        try { text = await readText(uri); } catch (e: any) { return { problem: `Could not read this file: ${e?.message || e}` }; }
        if (isIsfs(uri)) {
            const docName = decodeURIComponent(uri.path).replace(/^\/+/, '').replace(/\//g, '.');
            if (!/\.(cls|mac|int|inc)$/i.test(docName)) return { problem: 'Breakpoints work in classes and routines (.cls, .mac, .int).' };
            return { docName, namespace: (where.namespace || this.target.namespace).toUpperCase(), text };
        }
        const docName = docNameOfText(text, uri.path);
        if (!docName) return { problem: 'Could not tell which class or routine this file is.' };
        return { docName, namespace: (where.namespace || this.target.namespace).toUpperCase(), text };
    }

    sourceForDoc(docName: string, namespace: string) {
        const key = `${namespace}|${docName}`.toLowerCase();
        let hit = this.sources.get(key);
        if (!hit) {
            hit = this.findSource(docName, namespace);
            this.sources.set(key, hit);
        }
        return hit;
    }

    private async findSource(docName: string, namespace: string): Promise<{ path?: string; text: string }> {
        const candidates: vscode.Uri[] = [];
        const ns = namespace.toLowerCase();
        // a local workspace: the file that holds this class / routine
        if (this.target.docUri && !isIsfs(this.target.docUri)) {
            const dot = docName.lastIndexOf('.');
            const base = docName.slice(0, dot), ext = docName.slice(dot);
            const patterns = [`**/${base.replace(/\./g, '/')}${ext}`, `**/${base}${ext}`];
            for (const pattern of patterns) {
                try { candidates.push(...await vscode.workspace.findFiles(pattern, '**/node_modules/**', 5)); } catch { /* no workspace */ }
            }
        }
        // a server-side folder of this server and namespace, else the document read-only from the server
        const folder = (vscode.workspace.workspaceFolders ?? []).find(f => {
            if (!isIsfs(f.uri)) return false;
            const r = editorServerOf(f.uri);
            return (r.serverId ?? '').toLowerCase() === this.target.serverId.toLowerCase() && (r.namespace ?? '').toLowerCase() === ns;
        });
        if (folder) candidates.push(vscode.Uri.joinPath(folder.uri.with({ query: '' }), docPath(docName)));
        candidates.push(vscode.Uri.parse(`isfs-readonly://${this.target.serverId.toLowerCase()}:${ns}/${docPath(docName)}`));

        for (const uri of candidates) {
            try {
                const text = await readText(uri);
                if (uri.scheme === 'file' && (docNameOfText(text, uri.path) ?? '').toLowerCase() !== docName.toLowerCase()) continue;
                if (text.length) return { path: uriToSource(uri), text };
            } catch { /* try the next place */ }
        }
        log(`  no source found for ${docName} in ${namespace}`);
        return { text: '' };
    }

    /** In the editor-box mode the box carries the error's text, so VS Code's own red notice is left out; in the
     *  default mode VS Code's red box stays under the line and the value is typed in a field at the top. */
    showsErrorItself(text: string) {
        const how = setting<string>('iris-terminal.debug.onUndefined', 'panel');
        return !!undefinedNameIn(text) && (how === 'inline' || how === 'panel');
    }

    stoppedOnError(text: string) {
        log(`Paused on error: ${text}`);
        const name = undefinedNameIn(text);
        const how = setting<string>('iris-terminal.debug.onUndefined', 'panel');
        if (!name || how === 'off') return;
        void this.requestAt(name, text).then(async request => {
            if (!request) return this.askForValue(name, text);
            if (how === 'inline') { if (!(await showValueBox(request))) await this.askForValue(name, text); return; }
            if (how === 'panel' && await showPanelBox(request).catch(() => false)) return;
            if (how === 'editorField' && await showEditorField(request).catch(() => false)) return;
            await showTopValueBox(request);
        });
    }

    resumed() {
        if (this.session) closeValueBoxes(this.session);
    }

    /** Where the program stopped (the file and line), for the value box. Undefined when it could not be told. */
    private async requestAt(name: string, text: string): Promise<ValueBoxRequest | undefined> {
        const session = this.session;
        if (!session) return undefined;
        try {
            const threads = await session.customRequest('threads');
            const stack = await session.customRequest('stackTrace', { threadId: threads?.threads?.[0]?.id ?? 1, startFrame: 0, levels: 1 });
            const frame = stack?.stackFrames?.[0];
            if (!frame?.source?.path || !frame.line) return undefined;
            return { session, name, errorText: text, uri: sourceToUri(frame.source.path), line: Math.max(0, frame.line - 1) };
        } catch (e: any) {
            log(`  could not tell where the program stopped (${e?.message || e}); asking at the top`);
            return undefined;
        }
    }

    private async askForValue(name: string, text: string) {
        const session = this.session;
        if (!session) return;
        const value = await vscode.window.showInputBox({
            title: `${name} has no value`,
            prompt: `${text}  -  Type a value for ${name}: a number, a "string" in quotes or an expression. Enter sets it and continues. Esc leaves the program paused.`,
            placeHolder: '4.5   or   "text"',
            ignoreFocusOut: true
        });
        if (value === undefined || value.trim() === '') return;
        try {
            await session.customRequest('setExpression', { expression: name, value });
        } catch (e: any) {
            vscode.window.showErrorMessage(`IRIS Debug: could not set ${name}: ${e?.message || e}`);
            return;
        }
        // Continue through VS Code itself, so its toolbar and views follow.
        if (vscode.debug.activeDebugSession?.id === session.id) await vscode.commands.executeCommand('workbench.action.debug.continue');
        else vscode.window.showInformationMessage(`IRIS Debug: ${name} is set. Press Continue to go on.`);
    }

    endedWithError(text: string) {
        log(`The program ended on an error: ${text}`);
        const name = undefinedNameIn(text);
        const how = name
            ? ` To give ${name} a value, put a breakpoint on a line before it. When the debugger pauses there, add ${name} to Watch and use Set Value, or type  set ${name}=...  in the Debug Console.`
            : '';
        vscode.window.showWarningMessage(`IRIS Debug: the program ended on ${text}.${how}`);
    }
}

// ---- the "Debug" link ----------------------------------------------------------------------------------

/** Whether the InterSystems extension shows its own "Debug" link (then ours is named apart from it). */
export function upstreamLensShown(): boolean {
    return !!vscode.extensions.getExtension(UPSTREAM_ID) && setting(UPSTREAM_LENS_KEY, true);
}

export function debugLensTitle(): string {
    return upstreamLensShown() ? 'Debug (Terminal Bridge)' : 'Debug';
}

/** The formal parameters of a label / method as they are written in a call: "amount,months", "id,.out". */
function callParameters(text: string, line: number, isClass: boolean, path: string): string {
    const built = buildInvocation(text, line, isClass, path);
    if (!built.ok) return '';
    const open = built.code.indexOf('(', built.code.indexOf(isClass ? '..' : '^'));
    return open < 0 ? '' : built.code.slice(open + 1, built.code.lastIndexOf(')'));
}

async function debugMethod(context: vscode.ExtensionContext, uri: vscode.Uri, line: number) {
    let doc: vscode.TextDocument;
    try { doc = await vscode.workspace.openTextDocument(uri); } catch { return; }
    const text = doc.getText();
    const isClass = doc.languageId === 'objectscript-class' || /\.cls$/i.test(uri.path);
    const sig = findSignatures(text, isClass).find(s => s.line === line);
    if (!sig) { vscode.window.showInformationMessage('IRIS Debug: this line is not a label or a method any more.'); return; }

    let program: string;
    if (isClass) {
        if (sig.kind !== 'classmethod') {
            vscode.window.showInformationMessage('IRIS Debug: only a ClassMethod can be started directly. To debug an instance method, debug a ClassMethod that calls it and put a breakpoint inside it.');
            return;
        }
        const cls = classNameOf(text);
        if (!cls) { vscode.window.showInformationMessage('IRIS Debug: could not read the class name of this file.'); return; }
        program = `##class(${cls}).${sig.name}`;
    } else {
        const docName = isIsfs(uri) ? decodeURIComponent(uri.path).replace(/^\/+/, '').replace(/\//g, '.') : docNameOfText(text, uri.path);
        const routine = docName?.replace(/\.(mac|int|inc)$/i, '');
        if (!routine) { vscode.window.showInformationMessage('IRIS Debug: could not tell which routine this file is.'); return; }
        program = `${sig.name}^${routine}`;
    }

    const params = callParameters(text, line, isClass, uri.path);
    let args = '';
    if (params) {
        const last = context.workspaceState.get<Record<string, string>>(LAST_ARGS_KEY, {});
        const typed = await vscode.window.showInputBox({
            title: `Debug ${sig.name}`,
            prompt: `Arguments for ${sig.name}(${params}), separated by commas, written as in a call. Leave empty to pass none.`,
            placeHolder: params,
            value: last[program] ?? '',
            ignoreFocusOut: true
        });
        if (typed === undefined) return;
        args = typed.trim();
        await context.workspaceState.update(LAST_ARGS_KEY, { ...last, [program]: args });
    }
    if (doc.isDirty) log(`Note: ${uri.path} has unsaved changes; the server runs the last compiled version, so lines may not match.`);

    const programWithArgs = program + (isClass || args.length ? `(${args})` : '');
    await vscode.debug.startDebugging(vscode.workspace.getWorkspaceFolder(uri), {
        type: DEBUG_TYPE, request: 'launch', name: `Debug ${program}`, program: programWithArgs, docUri: uri.toString()
    });
}

/** Offered once: with both extensions there are two "Debug" links on every method. */
async function offerToHideUpstreamLens(context: vscode.ExtensionContext) {
    if (context.globalState.get<boolean>(LENS_HINT_KEY) || !upstreamLensShown() || !setting(DEBUG_LENS_ENABLED_KEY, true)) return;
    await context.globalState.update(LENS_HINT_KEY, true);
    const hide = 'Hide the InterSystems Debug link';
    const picked = await vscode.window.showInformationMessage(
        'IRIS Terminal Bridge now has its own debugger: the "Debug (Terminal Bridge)" link above methods and labels. ' +
        'The InterSystems extension shows a "Debug" link there too. Hide that one, so there is a single "Debug" link that starts this debugger?',
        hide, 'Keep both');
    if (picked === hide) {
        await vscode.workspace.getConfiguration().update(UPSTREAM_LENS_KEY, false, vscode.ConfigurationTarget.Global);
    }
}

// ---- registration --------------------------------------------------------------------------------------

export function registerIrisDebug(context: vscode.ExtensionContext, deps: DebugDeps, refreshLenses: () => void): vscode.Disposable[] {
    const factory: vscode.DebugAdapterDescriptorFactory = {
        async createDebugAdapterDescriptor(session: vscode.DebugSession): Promise<vscode.DebugAdapterDescriptor> {
            channel?.appendLine('');
            log(`---- ${session.name} ----`);
            let target: Resolved;
            try {
                target = await resolveTarget(context, deps, session.configuration, session.workspaceFolder);
            } catch (e: any) {
                log(`Not started: ${e?.message || e}`);
                throw e;
            }
            live.set(session.id, target);
            noteDebugNamespace(target.namespace);
            const host = new VsHost(target);
            host.session = session;
            const granularity = setting<string>('iris-terminal.debug.stepGranularity', 'command') === 'line' ? 'line' : 'command';
            const sessionTarget: SessionTarget = {
                url: debugSocketUrl(target.web, target.apiVersion), cookie: target.cookie, authorization: target.authorization,
                rejectUnauthorized: deps.getRejectUnauthorized(), namespace: target.namespace,
                stepGranularity: granularity, connectTimeoutMs: 20000
            };
            return new vscode.DebugAdapterInlineImplementation(new IrisDebugSession(sessionTarget, host));
        }
    };

    const provider: vscode.DebugConfigurationProvider = {
        async resolveDebugConfiguration(_folder, config) {
            // F5 with no launch.json: debug a method / label of the file in the editor
            if (!config.type && !config.request && !config.name) {
                const editor = vscode.window.activeTextEditor;
                if (!editor || !/^objectscript/.test(editor.document.languageId)) return undefined;
                const isClass = editor.document.languageId === 'objectscript-class';
                const sigs = findSignatures(editor.document.getText(), isClass).filter(s => s.kind !== 'method');
                if (!sigs.length) { vscode.window.showInformationMessage('IRIS Debug: nothing in this file can be started (no ClassMethod or label).'); return undefined; }
                const picked = await vscode.window.showQuickPick(sigs.map(s => ({ label: s.name, description: `line ${s.line + 1}`, sig: s })),
                    { title: 'IRIS Debug: what to debug?' });
                if (picked) await debugMethod(context, editor.document.uri, picked.sig.line);
                return undefined;
            }
            if (!config.program && config.request === 'launch') {
                vscode.window.showErrorMessage('IRIS Debug: the launch configuration needs "program", e.g. ##class(My.Class).Method(1,2) or Label^ROUTINE.');
                return undefined;
            }
            return config;
        }
    };

    void offerToHideUpstreamLens(context);

    return [
        vscode.debug.registerDebugAdapterDescriptorFactory(DEBUG_TYPE, factory),
        vscode.debug.registerDebugConfigurationProvider(DEBUG_TYPE, provider),
        vscode.commands.registerCommand('iris-terminal.debugMethod', (uri: vscode.Uri, line: number) => debugMethod(context, uri, line)),
        vscode.commands.registerCommand('iris-terminal.debug.showLog', () => {
            if (!channel) channel = vscode.window.createOutputChannel('IRIS Debug');
            channel.show(true);
        }),
        ...registerValueBox(context, log),
        ...registerDebugTerminal(DEBUG_TYPE),
        vscode.debug.onDidTerminateDebugSession(session => {
            const target = live.get(session.id);
            if (!target) return;
            live.delete(session.id);
            log(`---- ${session.name} ended ----`);
            void atelierLogout(target.web, target.cookie, { rejectUnauthorized: deps.getRejectUnauthorized(), timeoutMs: 8000 });
        }),
        vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration(DEBUG_LENS_ENABLED_KEY) || e.affectsConfiguration(UPSTREAM_LENS_KEY)) refreshLenses();
        }),
        vscode.extensions.onDidChange(() => refreshLenses()),
        { dispose: () => { channel?.dispose(); channel = undefined; } }
    ];
}
