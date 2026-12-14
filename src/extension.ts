import * as vscode from 'vscode';
import * as net from 'net';
import * as tls from 'tls';
import { registerGlobalWatch } from './watchPanel';
import { GLOBAL_VIEWER_HTML } from './globalViewerHtml';
import { registerGlobalJson } from './globalJsonFeature';
import { bodyOf, buildInvocation, findSignatures } from './methodRun';
import { focusSnippet, getSnippet, getSnippets, KillNote, loadClass, onDidChangeSnippets, pickAndRunSnippet, promptSaveSnippet, registerSnippetsView, saveClass, Snippet, updateSnippetCode } from './snippets';
import { clearHistory, deleteEntry, getEntry, getHistory, recordRun, setFavorite, titleOf } from './fillInHistory';
import { WatchClient } from './watchClient';
import { registerLocks } from './locksPanel';
import { registerGlobalInspector } from './globalInspectorPanel';
import { chooseSession } from './terminalChoice';
import { resolveEditorServer, ObjectScriptConn } from './editorServer';
import { NS_RE } from './patternSyntax';
import { RunLensProvider, RUN_LENS_SELECTOR, RUN_LENS_ENABLED_KEY } from './runLens';
import { registerIrisDebug } from './debug/debugFeature';
import { LongLines, OutputBlock, OutputBlocks, selectPathFor, zwExpression } from './zwCapture';
import { CmdToken, findCommandTokens, promptOf } from './termTokens';
import { VNode, vtFromJson, vtFromZw, vtLineValue, vtTopNames } from './valueTree';
import { ViewerStore } from './viewerStore';
import { classLineOf, classOfRoutine, docPath, ErrorLocation, findErrorLocations, intDocName, intLineOf } from './errorLinks';
import { Analysis, analyzeSelection, applyAnswers, buildFillParts, ClassContext, classifyAnswer, fillValuesToAnswers, findGlobalKills, flattenForTerminal, GlobalKill, hasLegacyBlocks, legacyNotes, ObjectChoice, objectExpression, parseClassContext, parseIncDefines, Slot } from './sendSelection';

let viewerPanel: vscode.WebviewPanel | undefined;
// True once the currently-open Data Inspector webview's script has announced itself as 'ready'
// (registered its message listener). Reset to false whenever a fresh panel is created, since a
// brand-new webview's script hasn't run yet and would silently drop a message sent too early.
let viewerPanelReady = false;
// Adds that arrive before the (re)created panel is ready get queued here and flushed once it is,
// instead of being lost to the classic "postMessage before the listener exists" race.
/** One capture for the Data Inspector: a global line (value), or a whole zw output (kind 'zw', its tree, and the
 *  variable / node to open at). */
interface ViewerAdd { server: string; global: string; value: string; time: string; kind?: 'zw'; tree?: VNode; selectPath?: string[] }
let queuedViewerAdds: ViewerAdd[] = [];
// "Open as JSON" documents: read-only (iris-json: scheme), kept in memory, the last 20.
const jsonDocs = new Map<string, string>();
let jsonDocSeq = 0;
// Extension-wide handle used for globalState access from functions outside activate().
let extContext: vscode.ExtensionContext | undefined;
const VIEWER_STATE_KEY = 'iris-terminal.globalViewerState';
// The webview is the source of truth for its own rich entry objects (delimiter, flipped,
// pieceSearch, hideEmpty, ...) and view state (Globals / JSON chip, selected and pinned entry, open tree nodes);
// every time it persists, it also mirrors that state here via 'syncState' so a fully-closed-and-reopened
// panel can be hydrated from something durable instead of starting empty (a webview's own
// vscode.setState() doesn't survive the panel being disposed).
interface ViewerState { entries: any[]; kindFilter: '' | 'globals' | 'json'; selectedId: string | null; pinnedId: string | null; open: string[] }
const EMPTY_VIEWER_STATE: ViewerState = { entries: [], kindFilter: '', selectedId: null, pinnedId: null, open: [] };
let lastKnownViewerState: ViewerState = { ...EMPTY_VIEWER_STATE };
// The captures live in a file (see viewerStore.ts); loaded once at startup, the panel waits for it.
let viewerStore: ViewerStore | undefined;
let viewerStateLoaded: Promise<void> = Promise.resolve();
// Setting "floating": the new window is being opened (captures that arrive meanwhile wait in queuedViewerAdds).
let creatingViewer: Promise<void> | undefined;
function sanitizeViewerState(raw: any): ViewerState {
    const r = raw && typeof raw === 'object' ? raw : {};
    return {
        entries: Array.isArray(r.entries) ? r.entries : [],
        kindFilter: r.kindFilter === 'globals' || r.kindFilter === 'json' ? r.kindFilter : '',
        selectedId: typeof r.selectedId === 'string' ? r.selectedId : null,
        pinnedId: typeof r.pinnedId === 'string' ? r.pinnedId : null,
        open: Array.isArray(r.open) ? r.open.filter((k: any) => typeof k === 'string') : []
    };
}
// The terminal that was focused right when a brand-new Data Inspector panel got created — stashed so
// the 'ready' handler can briefly focus the panel (to make "keep editor" unambiguous) and then hand
// focus straight back, instead of leaving it stuck on the panel.
let pendingKeepEditorTerminal: vscode.Terminal | undefined;

export type SslMode = 'require' | 'prefer' | 'off';

export interface IrisSession {
    terminal?: vscode.Terminal;
    client?: net.Socket | tls.TLSSocket;
    writeEmitter: vscode.EventEmitter<string>;
    nameEmitter: vscode.EventEmitter<string>;
    closeEmitter: vscode.EventEmitter<number | void>;
    decoder: InstanceType<typeof TextDecoder>;

    host: string;
    user: string;
    pass: string;
    serverId: string;
    serverDisplayName: string;
    initialNamespace: string;
    encoding: string;

    lastKnownNS: string;
    targetNamespace: string; // namespace to `zn` into once logged in, frozen at the start of each connect attempt
    userSent: boolean;
    passSent: boolean;
    nsSent: boolean;
    ready: boolean;         // at a prompt in the wanted namespace: code can be typed now
    isConnected: boolean;   // socket has produced data at least once
    isAlive: boolean;       // false once the socket has closed/errored and we're waiting for reconnect

    context: vscode.ExtensionContext;
    passSource: 'settings' | 'secret' | 'manual' | 'none';
    reauthPromptShown: boolean; // guards against firing multiple password prompts for one failed login
    output: OutputBlocks;       // the last command outputs, so a click on a zw output opens all of it
    longLines: LongLines;       // lines too long for VS Code's links get a short clickable row under them
    pendingInspect?: { cmd: string; token: CmdToken; until: number };   // a zw / w the extension typed, waiting for its output
    lastDataAt?: number;        // when the server last sent anything (Reconnect asks first if that was just now)
}

// Keep track of live sessions by their owning vscode.Terminal (not by name/title,
// which changes as the namespace changes and can collide across tabs).
export const sessions = new Map<vscode.Terminal, IrisSession>();

function getSecretKey(serverId: string, user: string): string {
    return `iris-terminal.password:${serverId}:${user}`;
}

export function activate(context: vscode.ExtensionContext) {

    extContext = context;
    viewerStore = new ViewerStore(context, VIEWER_STATE_KEY);
    viewerStateLoaded = viewerStore.load().then(saved => { lastKnownViewerState = sanitizeViewerState(saved); });
    context.subscriptions.push({ dispose: () => { void viewerStore?.flush(); } });

    // --- ENHANCED AUTO-PIN LISTENER ---
    const pinListener = vscode.window.onDidChangeActiveTextEditor(async (editor) => {
        if (editor && editor.document.uri.scheme === 'isfs') {
            // Strike 1: Immediate
            await vscode.commands.executeCommand('workbench.action.keepEditor');

            // Strike 2 & 3: After server handshake/refresh
            [200, 500].forEach(delay => {
                setTimeout(async () => {
                    if (vscode.window.activeTextEditor === editor) {
                        await vscode.commands.executeCommand('workbench.action.keepEditor');
                    }
                }, delay);
            });
        }
    });

    let disposable = vscode.commands.registerCommand('iris-terminal.open', async (uri?: vscode.Uri) => {
        const config = vscode.workspace.getConfiguration();
        const serverList: any = config.get('intersystems.servers') || config.get('interSystems.servers') || {};

        let activeServerName = '';
        let detectedNamespace = '';
        let targetUri = uri || vscode.window.activeTextEditor?.document.uri;

        if (targetUri && targetUri.scheme.startsWith('isfs')) {
            const parts = targetUri.authority.split(':');
            activeServerName = parts[0];
            detectedNamespace = parts[1] || '';
        } else if (targetUri) {
            const folder = vscode.workspace.getWorkspaceFolder(targetUri);
            if (folder) {
                activeServerName = vscode.workspace.getConfiguration('objectscript', folder.uri).get<string>('conn.server') || '';
                detectedNamespace = vscode.workspace.getConfiguration('objectscript', folder.uri).get<string>('conn.ns') || '';
            }
        }

        const serverItems: vscode.QuickPickItem[] = Object.keys(serverList).map(name => {
            const serverEntry = serverList[name];
            const isMatch = (name === activeServerName);
            const displayName = serverEntry.description && serverEntry.description.trim() !== "" ? serverEntry.description : name;
            return {
                label: isMatch ? `$(star-full) ${displayName}` : `$(server) ${displayName}`,
                description: serverEntry.webServer?.host || serverEntry.host || '',
                detail: name
            };
        });

        // Sort matched (starred) server to the top; stable otherwise.
        serverItems.sort((a, b) => Number(b.label.includes('star-full')) - Number(a.label.includes('star-full')));

        const selection = await vscode.window.showQuickPick(serverItems, { placeHolder: 'Select an IRIS server' });
        if (!selection || !selection.detail) return;

        // detectedNamespace was read from whatever isfs file/editor happened to be active,
        // which is only meaningful if it actually belongs to the server just picked. If the
        // user picked a different server than the one detected, that namespace belongs to the
        // OTHER server and must not be carried over - otherwise we'd try to `zn` into a
        // namespace name that may not even exist on this server.
        const chosenId = selection.detail;
        const serverLabel = selection.label.replace('$(star-full) ', '').replace('$(server) ', '');
        return await startTerminal(context, chosenId, serverLabel, chosenId === activeServerName ? detectedNamespace : '', true);
    });

    // --- GLOBAL VIEWER LINK PROVIDER (only inside IRIS terminals) ---
    let linkProvider = vscode.window.registerTerminalLinkProvider({
        provideTerminalLinks: (context: vscode.TerminalLinkContext) => {
            const session = sessions.get(context.terminal);
            if (!session) return [];
            // A piece of a long line (cut where it wraps, so VS Code asks for links at all): opens the whole line.
            if (session.longLines.lineForRow(context.line) !== undefined) {
                return [{
                    startIndex: 0,
                    length: context.line.length,
                    tooltip: 'Ctrl+Click to view in the Data Inspector',
                    data: { longLine: context.line, terminal: context.terminal }
                }];
            }
            // A command line at the prompt (USER>...): each variable and global in it is its own link, which shows
            // its current value. The line as a whole is not a global, so it gets no whole-line link.
            if (promptOf(context.line)) {
                return findCommandTokens(context.line).map(tok => ({
                    startIndex: tok.start,
                    length: tok.length,
                    tooltip: tok.kind === 'local'
                        ? 'Ctrl+Click to show ' + tok.ref + ' in the Data Inspector (types zw ' + tok.ref + ' at the prompt)'
                        : 'Ctrl+Click to show this node in the Data Inspector (writes its value at the prompt)',
                    data: { inspect: tok, terminal: context.terminal }
                }));
            }
            // A runtime error location (<UNDEFINED>zGetData+3^My.App.Cls.1): opens the INT code at that line.
            // Not on data lines (^g(1)=..., x=...): those keep their Data Inspector link.
            if (!/^\s*[\^%A-Za-z][^=\s]*=/.test(context.line)) {
                const errs = findErrorLocations(context.line);
                if (errs.length) {
                    return errs.map(e => ({
                        startIndex: e.start,
                        length: e.length,
                        tooltip: `Ctrl+Click to open ${intDocName(e.routine)} at ${e.label}+${e.offset}`,
                        data: { errorAt: e, terminal: context.terminal }
                    }));
                }
            }
            // Any row of a zw output (or of a JSON written with w x.%ToJSON()) opens that whole output.
            const hit = session.output.findCaptureLine(context.line);
            if (hit) {
                return [{
                    startIndex: 0,
                    length: context.line.length,
                    tooltip: hit.block.kind === 'zw' ? 'Ctrl+Click to open this zw output in the Data Inspector' : 'Ctrl+Click to open this JSON in the Data Inspector',
                    data: { capture: { blockId: hit.block.id, lineIndex: hit.lineIndex }, terminal: context.terminal }
                }];
            }
            const line = context.line.trim();
            if (line.includes('=')) {
                return [{
                    startIndex: 0,
                    length: context.line.length,
                    tooltip: 'Ctrl+Click to view in the Data Inspector',
                    data: { line: context.line, terminal: context.terminal }
                }];
            }
            return [];
        },
        handleTerminalLink: (link: any) => {
            if (link.data.errorAt) {
                const session = sessions.get(link.data.terminal);
                if (session) void openErrorLocation(session, link.data.errorAt);
                return;
            }
            if (link.data.longLine !== undefined) {
                const session = sessions.get(link.data.terminal);
                const line = session?.longLines.lineForRow(link.data.longLine);
                if (!session || line === undefined) {
                    vscode.window.showInformationMessage('IRIS Terminal: that line is no longer kept (only the last 50 long lines are). Print it again and click it.');
                    return;
                }
                // A line of a zw output opens the whole output; any other line opens like a clicked global line.
                const hit = session.output.findCaptureLine(line);
                if (hit) openCaptureInViewer(link.data.terminal, hit.block, hit.lineIndex);
                else openLineInViewer(link.data.terminal, line);
                return;
            }
            if (link.data.inspect) {
                const session = sessions.get(link.data.terminal);
                if (session) startInspect(session, link.data.inspect);
                return;
            }
            if (link.data.capture) {
                const session = sessions.get(link.data.terminal);
                const block = session?.output.byId(link.data.capture.blockId);
                if (session && block) openCaptureInViewer(link.data.terminal, block, link.data.capture.lineIndex);
                return;
            }
            openLineInViewer(link.data.terminal, link.data.line);
        }
    });

    // --- RIGHT-CLICK SWITCH NAMESPACE COMMAND ---
    let switchNamespaceDisposable = vscode.commands.registerCommand('iris-terminal.switchNamespace', async (terminalContext?: any) => {
        let targetTerminal: vscode.Terminal | undefined;

        if (terminalContext && terminalContext.terminalId) {
            targetTerminal = vscode.window.terminals.find(t => (t as any).id === terminalContext.terminalId);
        }
        if (!targetTerminal) {
            targetTerminal = vscode.window.activeTerminal;
        }
        if (!targetTerminal) return;

        const session = sessions.get(targetTerminal);
        if (!session || !session.client || !session.isAlive) {
            vscode.window.showWarningMessage('IRIS Terminal: this session is not connected.');
            return;
        }

        targetTerminal.show();

        // One line execution context string to safely pause for terminal inputs before modifying instances
        const singleLineInteractivePrompt =
            "d ##class(%SYS.Namespace).ListAll(.res) s num=0,ns=\"\" f { s ns=$o(res(ns)) q:ns=\"\"  s num=num+1,idx(num)=ns w !,num,\" - \",ns } r !!, \"Select Namespace Number: \",input s target=$g(idx(input)) i target'=\"\" { zn target } else { w \" -> Selection Canceled.\" } k res,num,ns,idx,input,target w !" + "\r\n";

        session.client.write(singleLineInteractivePrompt);
    });

    // --- RECONNECT COMMAND (also reachable by pressing 'r' after a disconnect) ---
    let reconnectDisposable = vscode.commands.registerCommand('iris-terminal.reconnect', async (terminalContext?: any) => {
        let targetTerminal: vscode.Terminal | undefined;
        if (terminalContext && terminalContext.terminalId) {
            targetTerminal = vscode.window.terminals.find(t => (t as any).id === terminalContext.terminalId);
        }
        if (!targetTerminal) {
            targetTerminal = vscode.window.activeTerminal;
        }
        if (!targetTerminal) return;

        const session = sessions.get(targetTerminal);
        if (!session) return;
        if (session.isAlive && session.lastDataAt && Date.now() - session.lastDataAt < 10000) {
            const ok = await vscode.window.showWarningMessage(
                `"${targetTerminal.name}" received output in the last few seconds. Reconnect anyway? Its IRIS process (and its variables) ends.`,
                { modal: true }, 'Reconnect');
            if (ok !== 'Reconnect') return;
        }
        reconnectSession(session, true);
    });

    // --- DISCONNECT COMMAND: drop a hung connection now instead of waiting for it to time out ---
    let disconnectDisposable = vscode.commands.registerCommand('iris-terminal.disconnect', async (terminalContext?: any) => {
        let targetTerminal: vscode.Terminal | undefined;
        if (terminalContext && terminalContext.terminalId) {
            targetTerminal = vscode.window.terminals.find(t => (t as any).id === terminalContext.terminalId);
        }
        if (!targetTerminal) targetTerminal = vscode.window.activeTerminal;
        if (!targetTerminal) return;
        const session = sessions.get(targetTerminal);
        if (!session) return;
        disconnectSession(session);
    });

    // --- CLEAR A STORED PASSWORD ---
    let clearPasswordDisposable = vscode.commands.registerCommand('iris-terminal.clearStoredPassword', async () => {
        const config = vscode.workspace.getConfiguration();
        const serverList: any = config.get('intersystems.servers') || config.get('interSystems.servers') || {};

        const items: vscode.QuickPickItem[] = [];
        for (const serverId of Object.keys(serverList)) {
            const user = serverList[serverId]?.username;
            if (user) items.push({ label: serverId, description: user });
        }
        if (items.length === 0) {
            vscode.window.showInformationMessage('IRIS Terminal: no servers with a username are configured.');
            return;
        }

        const picked = await vscode.window.showQuickPick(items, { placeHolder: 'Clear stored password for which server?' });
        if (!picked) return;

        await context.secrets.delete(getSecretKey(picked.label, picked.description!));
        vscode.window.showInformationMessage(`IRIS Terminal: cleared the stored password for ${picked.description}@${picked.label} (if one was stored).`);
    });

    let terminalCloseListener = vscode.window.onDidCloseTerminal((terminal) => {
        const session = sessions.get(terminal);
        if (session?.client) {
            session.client.removeAllListeners();
            session.client.destroy();
        }
        if (session) session.isAlive = false;          // the Fill-in tab may still hold it: it must not count as open
        sessions.delete(terminal);
        // the Fill-in tab's header named that terminal: say where Run goes now
        if (session && (fillInState?.session === session || panelSession === session)) {
            fillInView?.webview.postMessage({ type: 'target', text: runTargetText(fillInState ? { ...fillInState, session: undefined } : undefined) });
        }
    });

    registerViewerPanelSerializer(context);

    // Tracks the Data Inspector tab's real preview/pinned status (whatever the cause — our own
    // auto-keep, the manual pin button, or the user pinning it themselves via the tab's context
    // menu) so the webview can hide its pin icon once there's genuinely nothing left to pin.
    const viewerTabsListener = vscode.window.tabGroups.onDidChangeTabs(() => updateViewerPinnedState());

    context.subscriptions.push(disposable, linkProvider, pinListener, switchNamespaceDisposable, reconnectDisposable, disconnectDisposable, clearPasswordDisposable, terminalCloseListener, viewerTabsListener);
    context.subscriptions.push(...registerSendSelectionCommands(context));

    // Data Inspector > Open as JSON: read-only documents served from memory.
    context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider('iris-json', {
        provideTextDocumentContent: (uri: vscode.Uri) => jsonDocs.get(uri.query) ?? ''
    }));
    // The newest zw output of the active IRIS terminal, without clicking it (bind a key to it if you like).
    context.subscriptions.push(vscode.commands.registerCommand('iris-terminal.openLastZw', () => {
        const terminal = vscode.window.activeTerminal;
        const session = terminal ? sessions.get(terminal) : undefined;
        if (!terminal || !session) { vscode.window.showInformationMessage('IRIS Terminal: open an IRIS terminal first.'); return; }
        const block = session.output.lastCapture();
        if (!block) { vscode.window.showInformationMessage('IRIS Terminal: no zw output in this terminal yet. Run zw <variable>, then try again.'); return; }
        openCaptureInViewer(terminal, block, -1);
    }));
    context.subscriptions.push(...registerGlobalWatch(context, {
        getSslMode, getRejectUnauthorized, getPort: getTelnetPort, getSecretKey
    }));
    // Show as JSON (editor): a global (or one node and below) read over Global Watch's hidden connection, as a JSON
    // document with Refresh. The encoding and login of an open terminal on that server are lent, so nothing is asked twice.
    context.subscriptions.push(...registerGlobalJson({
        editorPlace: (uri: vscode.Uri) => {
            const t = editorTarget(uri);
            const s = t.serverId ? [...sessions.values()].find(x => x.serverId.toLowerCase() === t.serverId!.toLowerCase() && x.user && x.pass) : undefined;
            return { serverId: t.serverId, namespace: t.namespace, encoding: s?.encoding, login: s ? { user: s.user, password: s.pass } : undefined };
        }
    }));
    // Open Data Inspector - Global Watch: the WB Global Watch screen in an editor tab, over its own hidden session
    context.subscriptions.push(...registerGlobalInspector(context, {
        getSslMode, getRejectUnauthorized, getPort: getTelnetPort, getSecretKey,
        activeTerminalServer: () => { const t = vscode.window.activeTerminal; return t ? sessions.get(t)?.serverId : undefined; }
    }));
    // JSON from Global Watch (the WB screen's { } JSON / Node as JSON) -> a Data Inspector entry with its tree
    context.subscriptions.push(vscode.commands.registerCommand('iris-terminal.inspectJson', (a?: { server?: string; title?: string; json?: string }) => {
        if (!a || typeof a.json !== 'string') return;
        let data: unknown;
        try { data = JSON.parse(a.json); } catch { return; }
        const title = String(a.title || 'JSON');
        const text = JSON.stringify(data, null, 2);
        const tree: VNode = { t: 'node', k: [[title, vtFromJson(data, title)]] };
        showViewerEntry({ server: String(a.server || 'IRIS Server'), global: title, value: text, time: new Date().toLocaleTimeString(), kind: 'zw', tree });
    }));
    // IRIS: Manage Locks - the lock table of a server in an editor tab, over its own hidden session
    context.subscriptions.push(...registerLocks(context, {
        getSslMode, getRejectUnauthorized, getPort: getTelnetPort, getSecretKey,
        activeTerminalServer: () => { const t = vscode.window.activeTerminal; return t ? sessions.get(t)?.serverId : undefined; }
    }));
}

// ---------------------------------------------------------------------------------------------
// Send editor selection to an IRIS terminal (with variable / macro substitution)
// ---------------------------------------------------------------------------------------------

function registerSendSelectionCommands(context: vscode.ExtensionContext): vscode.Disposable[] {
    const runLens = new RunLensProvider();
    return [
        // One command now: send the code AND press Enter (the Fill-in view is the review step). The old
        // "send without running" id stays registered so a keybinding that used it keeps working.
        vscode.commands.registerCommand('iris-terminal.sendSelection', () => sendSelectionToIris(context)),
        vscode.commands.registerCommand('iris-terminal.runSelection', () => sendSelectionToIris(context)),
        vscode.commands.registerCommand('iris-terminal.runMethod', (uri: vscode.Uri, line: number) => runMethodInTerminal(uri, line)),
        vscode.commands.registerCommand('iris-terminal.runSnippet', () => pickAndRunSnippet(context, runSnippet)),
        ...registerSnippetsView(context, { run: runSnippet, edit: editSnippetInFillIn }),
        vscode.languages.registerCodeLensProvider(RUN_LENS_SELECTOR, runLens),
        vscode.workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration(RUN_LENS_ENABLED_KEY)) runLens.refresh(); }),
        // the debugger (src/debug): its "Debug" link is one of the lenses above
        ...registerIrisDebug(context, {
            getSecretKey, getRejectUnauthorized,
            terminalLogin: (serverId: string) => {
                const wanted = serverId.toLowerCase();
                for (const s of sessions.values()) {
                    if (s.serverId.toLowerCase() === wanted && s.user && s.pass) return { user: s.user, password: s.pass };
                }
                return undefined;
            }
        }, () => runLens.refresh()),
        runLens,
        vscode.window.registerWebviewViewProvider(FILL_IN_VIEW_ID, new FillInViewProvider(),
            { webviewOptions: { retainContextWhenHidden: true } }),
        onDidChangeSnippets(() => postFillInList())
    ];
}

// The server / namespace an editor belongs to (its isfs address, or the workspace's objectscript.conn).
function editorTarget(uri?: vscode.Uri): { serverId?: string; namespace?: string } {
    if (!uri) return {};
    const config = vscode.workspace.getConfiguration();
    const servers: Record<string, any> = config.get('intersystems.servers') || config.get('interSystems.servers') || {};
    const conn = vscode.workspace.getConfiguration('objectscript', uri).get<ObjectScriptConn>('conn');
    const r = resolveEditorServer({ scheme: uri.scheme, authority: uri.authority, query: uri.query }, conn, servers);
    return { serverId: r.serverId, namespace: r.namespace };
}

// Waits until a freshly opened terminal is logged in and at a prompt in its namespace.
async function waitUntilReady(session: IrisSession, timeoutMs = 45000): Promise<boolean> {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
        if (session.ready && session.isAlive) return true;
        if (session.terminal && !sessions.has(session.terminal)) return false;      // the terminal was closed meanwhile
        await new Promise(r => setTimeout(r, 150));
    }
    vscode.window.showWarningMessage(`IRIS Terminal: "${session.terminal?.name ?? 'the terminal'}" is not ready yet (still connecting or waiting for a login). Try again when it shows a prompt.`);
    return false;
}

// The terminal that code from this editor should go to (see terminalChoice.ts): one already on the editor's
// namespace, else one of the same server (switched with `zn`), else a new terminal opened on that server; if the
// editor's server is not known, any terminal as before (asked when there are several; opened when there is none).
async function acquireSession(uri?: vscode.Uri): Promise<{ session: IrisSession; switchTo?: string } | undefined> {
    const target = editorTarget(uri);
    const all = [...sessions.values()].filter(s => s.terminal);
    const active = vscode.window.activeTerminal;
    const choice = chooseSession(
        all.map(s => ({ serverId: s.serverId, ns: s.lastKnownNS, alive: s.isAlive && !!s.client, active: s.terminal === active })),
        target);

    if (choice.kind === 'use') {
        const session = all[choice.index];
        if (!session.ready && !(await waitUntilReady(session))) return undefined;
        return { session, switchTo: choice.switchTo };
    }
    if (choice.kind === 'reconnect') {
        vscode.window.showWarningMessage(`IRIS Terminal: the terminal for ${target.serverId} is disconnected. Reconnect it first (press Enter in the terminal, or right-click its tab).`);
        return undefined;
    }
    if (choice.kind === 'open' && target.serverId) {
        const config = vscode.workspace.getConfiguration();
        const servers: any = config.get('intersystems.servers') || config.get('interSystems.servers') || {};
        const entry = servers[target.serverId];
        const label = entry?.description && String(entry.description).trim() !== '' ? String(entry.description) : target.serverId;
        if (!extContext) return undefined;
        vscode.window.setStatusBarMessage(`IRIS Terminal: no terminal for ${label} is open - opening one${target.namespace ? ' in ' + target.namespace : ''}...`, 10000);
        const session = await startTerminal(extContext, target.serverId, label, target.namespace ?? '', false);
        if (!session) return undefined;
        return (await waitUntilReady(session)) ? { session } : undefined;
    }
    // editor's server unknown
    if (all.length === 0) {
        const session = await vscode.commands.executeCommand<IrisSession | undefined>('iris-terminal.open', uri);
        if (!session) return undefined;
        return (await waitUntilReady(session)) ? { session } : undefined;
    }
    const picked = await pickIrisSession();
    return picked ? { session: picked } : undefined;
}

// The IRIS terminal to send to: the only one, or - when several are open - the one picked from a list
// (the active one is listed first).
async function pickIrisSession(): Promise<IrisSession | undefined> {
    const all = [...sessions.values()].filter(s => s.terminal);
    if (all.length === 0) {
        const act = await vscode.window.showWarningMessage('IRIS Terminal: no IRIS terminal is open.', 'Open IRIS Terminal');
        if (act) await vscode.commands.executeCommand('iris-terminal.open');
        return undefined;
    }

    let chosen: IrisSession | undefined;
    if (all.length === 1) {
        chosen = all[0];
    } else {
        const active = vscode.window.activeTerminal;
        all.sort((a, b) => Number(b.terminal === active) - Number(a.terminal === active));
        const pick = await vscode.window.showQuickPick(
            all.map(s => ({
                label: s.terminal!.name,
                description: [s.terminal === active ? 'active' : '', (!s.isAlive || !s.client) ? 'disconnected' : ''].filter(Boolean).join(' · '),
                session: s
            })),
            { title: 'Send to which IRIS terminal?', placeHolder: 'Pick the terminal to send the code to' }
        );
        chosen = pick?.session;
    }
    if (!chosen) return undefined;

    if (!chosen.isAlive || !chosen.client) {
        vscode.window.showWarningMessage(`IRIS Terminal: "${chosen.terminal?.name}" is disconnected. Reconnect it first (right-click the terminal tab).`);
        return undefined;
    }
    return chosen;
}

function slotKindLabel(slot: Slot): string {
    switch (slot.kind) {
        case 'byref': return 'By-reference argument';
        case 'macro': return 'Macro';
        case 'relative': return 'Instance reference (only works inside a class)';
        default: return 'Variable';
    }
}

function validateSlotAnswer(slot: Slot, value: string): vscode.InputBoxValidationMessage | undefined {
    const info = classifyAnswer(value);
    if (info.kind === 'empty') return undefined;
    if (info.kind === 'invalid') {
        return { message: info.label, severity: vscode.InputBoxValidationSeverity.Warning };
    }
    if (info.kind === 'byref' && !slot.argSlot) {
        return { message: 'By reference — only valid where the original is a bare call argument', severity: vscode.InputBoxValidationSeverity.Warning };
    }
    if (slot.kind === 'byref' && info.kind !== 'byref') {
        return { message: `${info.label} — passed by value (type .name to keep it by reference)`, severity: vscode.InputBoxValidationSeverity.Info };
    }
    return { message: info.label, severity: vscode.InputBoxValidationSeverity.Info };
}

// Simple `#define Name value` macros found in the workspace's .inc files, to prefill the prompt.
async function findMacroDefinitions(): Promise<Record<string, string>> {
    const defs: Record<string, string> = {};
    try {
        const files = await vscode.workspace.findFiles('**/*.inc', '**/{node_modules,.git}/**', 300);
        const decoder = new TextDecoder('utf-8');
        for (const f of files) {
            try {
                Object.assign(defs, parseIncDefines(decoder.decode(await vscode.workspace.fs.readFile(f))));
            } catch { /* unreadable file: skip */ }
        }
    } catch { /* no workspace / search failed: no prefill */ }
    return defs;
}

// --- Send Selection ---------------------------------------------------------------------------

async function sendSelectionToIris(context: vscode.ExtensionContext) {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
        vscode.window.showInformationMessage('IRIS Terminal: open a file and select some code first.');
        return;
    }

    let text = editor.selections.map(s => editor.document.getText(s)).filter(t => t.trim() !== '').join('\n');
    if (text.trim() === '') text = editor.document.lineAt(editor.selection.active.line).text;   // no selection: current line
    if (text.trim() === '') {
        vscode.window.showInformationMessage('IRIS Terminal: nothing to send.');
        return;
    }
    text = text.replace(/\r\n/g, '\n');

    // The class the code comes from: lets `..Method(` become `##class(Pkg.Class).Method(` and tells instance methods apart.
    // (only looked up when the code uses `..` or $this: nothing to translate otherwise)
    const usesCurrentClass = /\.\.[A-Za-z%]|\$this/i.test(text);
    await sendCodeToIris(text, usesCurrentClass ? parseClassContext(editor.document.getText()) : undefined, { docUri: editor.document.uri });
}

// "Run in Terminal" lens on a label / function / method signature: build the call and send it like a selection.
// The body of what it calls is read too, so a kill on a global inside it is shown in the Fill-in view.
async function runMethodInTerminal(uri: vscode.Uri, line: number) {
    let doc: vscode.TextDocument;
    try { doc = await vscode.workspace.openTextDocument(uri); } catch { return; }
    const text = doc.getText();
    const isClass = doc.languageId === 'objectscript-class' || /\.cls$/i.test(uri.path);
    const built = buildInvocation(text, line, isClass, uri.path);
    if (!built.ok) { vscode.window.showInformationMessage(`IRIS Terminal: ${built.error}`); return; }
    const where = findSignatures(text, isClass).find(sg => sg.line === line)?.name;
    const bodyKills: KillNote[] = findGlobalKills(bodyOf(text, line, isClass))
        .map(k => ({ text: k.text, whole: k.whole, indirect: k.indirect, where }));
    await sendCodeToIris(built.code, isClass ? parseClassContext(text) : undefined, { docUri: uri, bodyKills });
}

// Running a snippet (Snippets tab or "IRIS: Run Snippet..."): the terminal is picked the usual way (no editor, so: the
// only one, asked when there are several, opened when there is none), then which namespace to run in (`zn` there first
// when it is not the terminal's), then the Fill-in view asks for the snippet's variables.
async function runSnippet(snip: Snippet) {
    await sendCodeToIris(snip.code, loadClass(snip.cls), { bodyKills: snip.bodyKills, askNamespace: snip.name });
}

// Namespace lists per server, read once per VS Code session over a short hidden connection (like Global Watch does).
const namespaceCache = new Map<string, Promise<string[]>>();

function serverNamespaces(session: IrisSession): Promise<string[]> {
    const key = `${session.serverId}|${session.user}`.toLowerCase();
    let p = namespaceCache.get(key);
    if (!p) {
        p = (async () => {
            const client = new WatchClient({
                host: session.host, port: getTelnetPort(), user: session.user, pass: session.pass,
                encoding: session.encoding, sslMode: getSslMode(), rejectUnauthorized: getRejectUnauthorized(),
                connectTimeoutMs: 20000, requestTimeoutMs: 20000
            });
            try {
                await client.connect();
                return await client.listNamespaces();
            } finally {
                client.close('done');
            }
        })();
        namespaceCache.set(key, p);
        p.catch(() => { if (namespaceCache.get(key) === p) namespaceCache.delete(key); });   // try again next time
    }
    return p;
}

/** Which namespace to run in: the terminal's current one first (Enter = run there), the server's others as they load.
 *  A namespace name can also be typed. Returns undefined when cancelled. */
function pickNamespace(session: IrisSession, title: string, preferred?: string): Promise<string | undefined> {
    return new Promise(resolve => {
        const current = (session.lastKnownNS || '').toUpperCase();
        type NsItem = vscode.QuickPickItem & { ns: string };
        const qp = vscode.window.createQuickPick<NsItem>();
        qp.title = `Run "${title}" on ${session.terminal?.name ?? session.serverDisplayName} - in which namespace?`;
        qp.placeholder = 'Enter runs it in the current namespace; another one is switched to with zn first';
        const setItems = (names: string[], note?: string) => {
            const others = names.map(n => n.toUpperCase()).filter(n => n !== current).sort();
            const items: NsItem[] = [];
            if (current) items.push({ label: current, description: 'current', ns: current });
            for (const n of others) items.push({ label: n, ns: n });
            if (note) items.push({ label: '', kind: vscode.QuickPickItemKind.Separator, ns: '' }, { label: note, ns: '', alwaysShow: true });
            const want = preferred?.toUpperCase();
            if (want && !items.some(i => i.ns === want) && NS_RE.test(want)) items.splice(current ? 1 : 0, 0, { label: want, description: 'where it ran before', ns: want });
            const active = qp.activeItems[0]?.ns || want;
            qp.items = items;
            const keep = active ? items.find(i => i.ns === active) : undefined;
            if (keep) qp.activeItems = [keep];
        };
        setItems([]);
        qp.busy = true;
        let done = false;
        serverNamespaces(session).then(
            names => { if (!done) { qp.busy = false; setItems(names); } },
            err => { if (!done) { qp.busy = false; setItems([], `Could not read the namespace list: ${err?.message ?? err}. Type a namespace name to use another one.`); } });
        qp.onDidAccept(() => {
            const picked = qp.selectedItems[0]?.ns || qp.activeItems[0]?.ns;
            const typed = qp.value.trim().toUpperCase();
            const ns = picked || (NS_RE.test(typed) ? typed : '');
            if (!ns) return;
            done = true;
            resolve(ns);
            qp.hide();
        });
        qp.onDidHide(() => { if (!done) { done = true; resolve(undefined); } qp.dispose(); });
        qp.show();
    });
}

// "Edit code" on a snippet: its code in the Fill-in tab's edit mode, with Save / Save and run instead of Run.
async function editSnippetInFillIn(snip: Snippet) {
    const fresh = extContext ? getSnippet(extContext, snip.id) ?? snip : snip;
    const busy = fillInState;
    // the tab now always holds something; ask only when another snippet's code is being edited there
    if (busy?.snippetEdit && busy.snippetEdit.id !== fresh.id) {
        const ok = await vscode.window.showWarningMessage(`The Fill-in tab is in use for editing the snippet "${busy.snippetEdit.name}". Replace it?`, { modal: true }, 'Replace');
        if (ok !== 'Replace') return;
    }
    const cls = loadClass(fresh.cls);
    const analysis = analyzeSelection(fresh.code, cls);
    await openFillIn({
        session: undefined, terminalName: '', src: fresh.code, analysis, run: false, prefix: '', cls,
        kills: findGlobalKills(fresh.code), bodyKills: fresh.bodyKills ?? [], snippetEdit: { id: fresh.id, name: fresh.name }
    }, {});
}

interface SendOptions {
    docUri?: vscode.Uri;
    /** kills on globals inside the method that the code calls (not visible in the code itself) */
    bodyKills?: KillNote[];
    /** ask which namespace to run in once the terminal is known (the value is the title: the snippet's name) */
    askNamespace?: string;
}

// Pipeline for any code: pick the terminal, find what needs filling in, then send (and run) it.
async function sendCodeToIris(text: string, cls: ClassContext | undefined, opts: SendOptions = {}) {
    const run = true;
    const acquired = await acquireSession(opts.docUri);
    if (!acquired) return;
    const session = acquired.session;
    const terminalName = session.terminal?.name ?? 'IRIS';
    let switchTo = acquired.switchTo;
    if (opts.askNamespace !== undefined) {
        const ns = await pickNamespace(session, opts.askNamespace);
        if (ns === undefined) return;                                         // cancelled
        switchTo = ns.toUpperCase() !== session.lastKnownNS.toUpperCase() ? ns.toUpperCase() : undefined;
    }
    // The terminal is on another namespace than the editor: `zn` it first, in the same line (if the namespace does not exist
    // the error stops the line, so the code never runs in the wrong place).
    const prefix = switchTo && NS_RE.test(switchTo) ? `zn "${switchTo}" ` : '';
    if (prefix) vscode.window.setStatusBarMessage(`IRIS Terminal: switching "${terminalName}" to namespace ${switchTo} for this run`, 6000);

    const analysis = analyzeSelection(text, cls);
    const kills = findGlobalKills(text);
    const bodyKills = opts.bodyKills ?? [];
    const legacy = legacyNoteText(text);

    // Nothing to ask (no variables, no object needed), nothing destructive to point out and nothing in old-style code
    // to check: send right away.
    if (analysis.slots.length === 0 && analysis.objectRefs.length === 0 && kills.length === 0 && bodyKills.length === 0 && !legacy.warn) {
        await deliverToIris(session, terminalName, prefix + flattenForTerminal(applyAnswers(text, analysis, {})), run);
        return;
    }

    // Otherwise open the fill-in view. Every field starts empty (= keep the original); only a macro found
    // in a workspace .inc file starts with its value.
    const initial = await macroPrefill(analysis);
    await openFillIn({ session, terminalName, src: text, analysis, run, prefix, cls, kills, bodyKills, notes: legacy.text || undefined }, initial);
}

// Starting values for unknown macros: simple `#define Name value` lines found in the workspace's .inc files.
async function macroPrefill(analysis: Analysis): Promise<Record<string, string>> {
    const initial: Record<string, string> = {};
    const wanted = analysis.slots.filter(s => s.kind === 'macro' && !s.text.includes('('));
    if (wanted.length === 0 || !vscode.workspace.getConfiguration('iris-terminal.sendSelection').get<boolean>('lookupMacros', true)) return initial;
    const defs = await findMacroDefinitions();
    for (const slot of wanted) {
        const v = defs[slot.text.slice(3).toLowerCase()] ?? '';
        if (v.trim() !== '') initial[slot.key] = v;
    }
    return initial;
}

// Writes the line to the terminal. Returns false if it was not sent (nothing to send, or the session
// dropped) so a caller can keep its UI open.
async function deliverToIris(session: IrisSession, terminalName: string, finalText: string,
    run: boolean, beforeWrite?: () => Promise<void>): Promise<boolean> {
    if (finalText === '') {
        vscode.window.showInformationMessage('IRIS Terminal: nothing to send.');
        return false;
    }

    // The terminal may have been closed, or the session dropped, while the fill-in view was open.
    if (session.terminal && !sessions.has(session.terminal)) {
        vscode.window.showWarningMessage(`IRIS Terminal: "${terminalName}" was closed - nothing was sent.`);
        return false;
    }
    if (!session.isAlive || !session.client || (session.client as any).destroyed) {
        vscode.window.showWarningMessage(`IRIS Terminal: "${terminalName}" disconnected before the text could be sent.`);
        return false;
    }

    if (beforeWrite) await beforeWrite();

    // Same path as the keyboard: bytes straight to the server, which echoes them. "Send" stops before
    // Enter so the line can be reviewed or edited in the terminal; "Send and Run" adds Enter.
    session.client.write(encodeInput(finalText + (run ? '\r' : ''), session.encoding));
    session.terminal?.show(false);                // focus the terminal (Send: Enter is one key away; Run: see the output)
    return true;
}

// --- the fill-in view: the code with the variables as inline inputs ------------------------------
// A tab in the bottom panel (next to Terminal), always there. Empty, it is a box to paste or type code into and run;
// Ctrl+Alt+R puts code that needs filling in into it (as before). On its right: Favorites | History | Snippets.
// History keeps what was RUN from this tab (fillInHistory.ts). After a run the code stays, to run again with other
// values; Clear empties it.

const FILL_IN_VIEW_ID = 'iris-terminal.fillIn';

interface FillInState {
    session?: IrisSession;   // none while a saved snippet's code is being edited (nothing runs from that screen)
    terminalName: string;
    src: string;
    analysis: Analysis;
    run: boolean;
    prefix: string;          // typed before the code, e.g. `zn "ACC" ` when the terminal has to change namespace first
    cls?: ClassContext;      // the class the code came from (re-used when the code is edited in the view)
    kills: GlobalKill[];     // kills on globals written in the code (marked in the view)
    bodyKills: KillNote[];   // kills inside the method the code calls (listed only)
    snippetEdit?: { id: string; name: string };   // editing a saved snippet's code (Snippets tab > Edit code)
    notes?: string;          // old-style code: how it is sent / what to check (shown under the code)
    // Code put in the tab itself (pasted / typed, or from its list) has no terminal yet: it is chosen at Run.
    namespace?: string;      // from History: the namespace it ran in (`zn` there first when the terminal is elsewhere)
    askNamespace?: string;   // from Snippets: ask which namespace at Run (the value is the snippet's name)
}

/** The line shown under the code for old-style code: what is rewritten, and what may not run the same on one line. */
function legacyNoteText(src: string): { text: string; warn: boolean } {
    const warnings = legacyNotes(src);
    const parts: string[] = [];
    if (hasLegacyBlocks(src)) parts.push('Dot blocks and FOR / IF without braces are sent wrapped in { }, so they run the same on one line.');
    parts.push(...warnings);
    return { text: parts.join(' '), warn: warnings.length > 0 };
}

let fillInView: vscode.WebviewView | undefined;
let fillInReady = false;
let fillInState: FillInState | undefined;
let fillInBusy = false;

function killNotes(kills: GlobalKill[]): KillNote[] {
    return kills.map(k => ({ text: k.text, whole: k.whole, indirect: k.indirect }));
}

function postFillInLoad(initial: Record<string, string>, note?: string, initialObject?: { mode: string; value: string }) {
    const st = fillInState;
    if (!st || !fillInView) return;
    const info: Record<string, string> = {};
    for (const slot of st.analysis.slots) {
        const uses = slot.occurrences.length > 1 ? ` (used ${slot.occurrences.length}×)` : '';
        info[slot.key] = `${slotKindLabel(slot)}${uses}`;
    }
    fillInView.webview.postMessage({
        type: 'load',
        terminal: st.session ? st.terminalName : '',
        target: runTargetText(st),
        initialObject: initialObject ?? null,
        runLabel: st.run ? 'Run' : 'Send',
        parts: buildFillParts(st.src, st.analysis, st.kills),
        info,
        initial,
        kills: killNotes(st.kills),
        bodyKills: st.bodyKills,
        note: note ?? st.notes ?? '',
        editOnly: !!st.snippetEdit,
        snippetName: st.snippetEdit?.name ?? '',
        editText: st.snippetEdit ? st.src : '',
        object: st.analysis.objectRefs.length === 0 ? null : {
            className: st.analysis.className ?? '',
            count: st.analysis.objectRefs.length,
            uses: [...new Set(st.analysis.objectRefs.map(r => r.text))].slice(0, 4)
        }
    });
}

let fillInInitial: Record<string, string> = {};

let fillInInitialObject: { mode: string; value: string } | undefined;

async function openFillIn(state: FillInState, initial: Record<string, string>, initialObject?: { mode: string; value: string }) {
    fillInState = state;
    fillInInitial = initial;
    fillInInitialObject = initialObject;
    fillInOpenedAt = Date.now();                       // our own opening: not "the tab clicked by hand" (see onDidChangeVisibility)
    if (fillInView && fillInReady) postFillInLoad(initial, undefined, initialObject);   // else: sent when the view reports it is ready
    await vscode.commands.executeCommand(`${FILL_IN_VIEW_ID}.focus`);
    // The tab is always loaded, so the code got there before VS Code moved the focus to it, and that focus change
    // takes the cursor out of the field: put it in the first field again now that the tab has the focus.
    fillInView?.webview.postMessage({ type: 'focusStart' });
}

let fillInOpenedAt = 0;

/** Back to the empty box (Clear, or after a snippet edit). The tab itself stays. */
async function closeFillIn(focusBox = false) {
    fillInState = undefined;
    fillInInitial = {};
    fillInInitialObject = undefined;
    fillInView?.webview.postMessage({ type: 'scratch', target: runTargetText(undefined), focus: focusBox });
}

// ---- running code that was put in the tab itself: the terminal is chosen at Run ----

let panelSession: IrisSession | undefined;    // the terminal the last run from the tab went to (used again)

const usable = (s?: IrisSession) => !!s && !!s.terminal && sessions.has(s.terminal) && s.isAlive && !!s.client;

/** "Run to <terminal>" for the header: where the code goes when Run is pressed. */
function runTargetText(st: FillInState | undefined): string {
    if (st?.session) return st.terminalName;
    const ns = st?.askNamespace !== undefined ? ' (asks which namespace)' : st?.namespace ? ' (in ' + st.namespace + ')' : '';
    const open = [...sessions.values()].filter(x => usable(x));
    const name = usable(panelSession) ? panelSession!.terminal!.name : open.length === 1 ? open[0].terminal!.name
        : open.length === 0 ? 'a new IRIS terminal' : 'the IRIS terminal you pick';
    return name + ns;
}

/** Makes sure the code has a terminal: the one it came with, else the last one used from the tab, else the usual
 *  choice (the only one / pick from a list / open one). A namespace from History or asked for a snippet: `zn` first. */
async function sessionForRun(st: FillInState): Promise<boolean> {
    if (usable(st.session)) return true;
    if (st.session) {
        // its terminal was closed (or disconnected): start over, keeping the namespace it was meant for
        const zn = /^zn "([^"]+)" $/.exec(st.prefix);
        if (zn && !st.namespace) st.namespace = zn[1];
        st.session = undefined;
        st.prefix = '';
    }
    let s = usable(panelSession) ? panelSession : undefined;
    let opened = false;
    if (!s) {
        opened = ![...sessions.values()].some(x => usable(x));
        const got = await acquireSession(undefined);          // none open: pick a server, a terminal opens
        if (!got) return false;
        s = got.session;
    }
    let target = st.namespace;
    if (st.askNamespace !== undefined || opened) {
        // a snippet, or a terminal just opened for it: which namespace (the one it ran in before is preselected)
        const ns = await pickNamespace(s, st.askNamespace ?? titleOf(st.src, 40), st.namespace);
        if (ns === undefined) return false;                                   // cancelled
        target = ns;
    }
    panelSession = s;
    st.session = s;
    st.terminalName = s.terminal?.name ?? 'IRIS';
    st.prefix = target && NS_RE.test(target) && target.toUpperCase() !== (s.lastKnownNS || '').toUpperCase() ? `zn "${target.toUpperCase()}" ` : '';
    if (target) st.namespace = target.toUpperCase();
    st.askNamespace = undefined;
    return true;
}

/** After a run from the tab: into History (the code as written, the values typed), and "Ran in ..." in the tab. */
async function afterRun(st: FillInState, code: string, values: Record<string, string>, object?: ObjectChoice) {
    const zn = /^zn "([^"]+)" $/.exec(st.prefix);
    const ns = zn ? zn[1] : (st.session?.lastKnownNS || st.namespace || '').toUpperCase();
    if (ns) st.namespace = ns;                  // run again after its terminal closed: this namespace is offered first
    if (extContext) {
        await recordRun(extContext.globalState, {
            code, values, object: object ? { mode: object.mode, value: object.value } : undefined, cls: saveClass(st.cls),
            bodyKills: st.bodyKills.length ? st.bodyKills : undefined, namespace: ns || undefined, terminal: st.terminalName
        });
        postFillInList();
    }
    fillInView?.webview.postMessage({ type: 'ran', terminal: st.terminalName, ns, time: new Date().toLocaleTimeString() });
}

/** Run plain code from the tab (typed / edited): the fields first when it has variables (or uses an object),
 *  else straight to the terminal. `newOnly`: only variables that were not there before count (edit mode). */
async function runPlainCode(st: FillInState, src: string, newOnly: boolean) {
    const analysis = analyzeSelection(src, st.cls);
    const before = new Set(newOnly ? st.analysis.slots.map(x => x.key) : []);
    const added = analysis.slots.filter(x => !before.has(x.key));
    if (added.length > 0 || (analysis.objectRefs.length > 0 && !(newOnly && st.analysis.objectRefs.length > 0))) {
        const what = added.length > 0 ? added.map(x => x.text).join(', ') : 'the object';
        await reloadFillIn(st, src, `Fill in ${what}, then run (empty = keep as is).`);
        return;
    }
    if (!(await sessionForRun(st))) return;
    const finalText = flattenForTerminal(applyAnswers(src, analysis, {}));
    if (!(await deliverToIris(st.session!, st.terminalName, st.prefix + finalText, st.run))) return;
    fillInState = { ...st, src, analysis, kills: findGlobalKills(src), notes: legacyNoteText(src).text || undefined };
    await afterRun(st, src, {});
}

/** Run the code with the values in its fields (Run, or ▶ on a History entry). */
async function runFilledCode(st: FillInState, values: Record<string, string>, object: ObjectChoice | undefined): Promise<void> {
    const answers = fillValuesToAnswers(st.analysis, values);
    const problems: string[] = [];
    if (object) {
        const expr = objectExpression(st.analysis, object);
        const uses = [...new Set(st.analysis.objectRefs.map(r => r.text))].slice(0, 3).join(', ');
        if (expr === '') {
            problems.push(`${uses}: no object given - it will fail at the terminal`);
        } else if (object.mode !== 'new') {
            const info = classifyAnswer(object.value);
            if (info.kind === 'invalid') problems.push(`object: ${info.label}`);
        }
    }
    for (const slot of st.analysis.slots) {
        const a = answers[slot.key];
        if (!a) continue;
        const m = validateSlotAnswer(slot, a);
        if (m && m.severity === vscode.InputBoxValidationSeverity.Warning) problems.push(`${slot.text}: ${m.message}`);
    }
    if (problems.length > 0) {
        const pick = await vscode.window.showWarningMessage(`IRIS Terminal: ${problems.join(' · ')}`, 'Send anyway');
        if (pick !== 'Send anyway') return;     // stays so it can be fixed
    }
    if (!(await sessionForRun(st))) return;
    const finalText = flattenForTerminal(applyAnswers(st.src, st.analysis, answers, object));
    if (!(await deliverToIris(st.session!, st.terminalName, st.prefix + finalText, st.run))) return;
    await afterRun(st, st.src, values, object);
}

/** A fresh state for code put in the tab (no terminal yet). */
async function stateForTabCode(code: string, cls: ClassContext | undefined, bodyKills: KillNote[] | undefined,
    where: { namespace?: string; askNamespace?: string }): Promise<{ st: FillInState; initial: Record<string, string> }> {
    const analysis = analyzeSelection(code, cls);
    const st: FillInState = {
        session: undefined, terminalName: '', src: code, analysis, run: true, prefix: '', cls,
        kills: findGlobalKills(code), bodyKills: bodyKills ?? [], notes: legacyNoteText(code).text || undefined, ...where
    };
    return { st, initial: await macroPrefill(analysis) };
}

/** The tab is busy editing a snippet: ask before putting something else in. */
async function mayReplaceFillIn(): Promise<boolean> {
    const busy = fillInState;
    if (!busy?.snippetEdit) return true;
    const ok = await vscode.window.showWarningMessage(`The Fill-in tab is in use for editing the snippet "${busy.snippetEdit.name}". Replace it?`, { modal: true }, 'Replace');
    return ok === 'Replace';
}

// ---- the list on the right: Favorites | History | Snippets ----

function postFillInList() {
    if (!fillInView || !fillInReady || !extContext) return;
    const show = (code: string) => code.replace(/\r\n?/g, '\n');
    const history = getHistory(extContext.globalState).map(e => ({
        id: e.id, title: titleOf(e.code), code: show(e.code), fav: !!e.fav, at: e.at, runs: e.runs, ns: e.namespace ?? '', terminal: e.terminal ?? '',
        values: Object.entries(e.values).map(([k, v]) => [k.slice(k.indexOf(':') + 1), v]),
        object: e.object ? (e.object.mode === 'new' ? '%New()' : e.object.mode === 'openid' ? '%OpenId(' + e.object.value + ')' : e.object.value) : ''
    }));
    const snippets = getSnippets(extContext).map(x => ({ id: x.id, name: x.name, title: titleOf(x.code), code: show(x.code) }));
    fillInView.webview.postMessage({ type: 'list', history, snippets });
}

/** A History entry or a snippet into the tab (fields filled with the values it ran with last). */
async function loadListItem(kind: string, id: string): Promise<{ st: FillInState; values: Record<string, string>; object?: ObjectChoice } | undefined> {
    if (!extContext) return undefined;
    if (kind === 'h') {
        const e = getEntry(extContext.globalState, id);
        if (!e) { postFillInList(); return undefined; }
        const { st, initial } = await stateForTabCode(e.code, loadClass(e.cls), e.bodyKills, { namespace: e.namespace });
        const values = { ...initial, ...e.values };
        const object = e.object && st.analysis.objectRefs.length > 0
            ? { mode: (e.object.mode === 'new' || e.object.mode === 'openid' ? e.object.mode : 'var') as ObjectChoice['mode'], value: e.object.value } : undefined;
        return { st, values, object };
    }
    const snip = getSnippet(extContext, id);
    if (!snip) { postFillInList(); return undefined; }
    const { st, initial } = await stateForTabCode(snip.code, loadClass(snip.cls), snip.bodyKills, { askNamespace: snip.name });
    return { st, values: initial };
}

// The object choice sent by the view (only meaningful when the code uses `..Method(` / `..Property` / `$this`).
function objectFromMsg(st: FillInState, msg: any): ObjectChoice | undefined {
    if (st.analysis.objectRefs.length === 0) return undefined;
    const mode = msg?.object?.mode === 'new' || msg?.object?.mode === 'openid' ? msg.object.mode : 'var';
    return { mode, value: String(msg?.object?.value ?? '') };
}

// Text typed in edit mode: normalised line ends, nothing else touched.
function editedText(msg: any): string {
    return String(msg?.text ?? '').replace(/\r\n?/g, '\n');
}

// The code changed in edit mode: analyse it again and show it with fields for what it needs now.
async function reloadFillIn(st: FillInState, src: string, note?: string) {
    const analysis = analyzeSelection(src, st.cls);
    fillInState = { ...st, src, analysis, kills: findGlobalKills(src), notes: legacyNoteText(src).text || undefined };
    fillInInitial = await macroPrefill(analysis);
    postFillInLoad(fillInInitial, note);
}

class FillInViewProvider implements vscode.WebviewViewProvider {
    resolveWebviewView(view: vscode.WebviewView) {
        fillInView = view;
        fillInReady = false;
        view.webview.options = { enableScripts: true };
        view.webview.html = fillInHtml(getFillInNonce(), view.webview.cspSource);
        view.onDidDispose(() => { if (fillInView === view) { fillInView = undefined; fillInReady = false; } });
        // Opening the tab by hand (clicking "IRIS Fill-in") shows the empty box: what was in it (code from Ctrl+Alt+R or
        // from the list, or code that already ran - it is in History) is cleared. Kept: a snippet being edited, and
        // text typed in the empty box that has not been run. Ctrl+Alt+R and the list open it with their code as before.
        view.onDidChangeVisibility(() => {
            if (!view.visible || Date.now() - fillInOpenedAt < 2000) return;
            const st = fillInState;
            if (!st || st.snippetEdit) return;
            void closeFillIn(false);
        });

        view.webview.onDidReceiveMessage(async (msg: any) => {
            if (msg?.type === 'ready') {
                fillInReady = true;
                if (fillInState) postFillInLoad(fillInInitial, undefined, fillInInitialObject);
                else view.webview.postMessage({ type: 'scratch', target: runTargetText(undefined), focus: false });
                postFillInList();
                return;
            }
            // Esc: back to the editor; what is in the tab stays
            if (msg?.type === 'escape') {
                await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
                return;
            }

            // ---- the list on the right ----
            if (msg?.type === 'itemLoad' || msg?.type === 'itemRun') {
                if (!(await mayReplaceFillIn())) return;
                const got = await loadListItem(String(msg.kind), String(msg.id));
                if (!got) return;
                const { st: fresh, values, object } = got;
                fillInState = fresh;
                fillInInitial = values;
                fillInInitialObject = object;
                const needs = fresh.analysis.slots.length > 0 || fresh.analysis.objectRefs.length > 0;
                // ▶ runs it now: a History entry with the values it ran with; a snippet only when nothing needs filling in
                const runNow = msg.type === 'itemRun' && (msg.kind === 'h' || !needs);
                postFillInLoad(values, runNow || !needs ? undefined : (msg.type === 'itemRun' ? 'Fill in the variables, then run (empty = keep as is).' : undefined), object);
                if (runNow) {
                    if (fillInBusy) return;
                    fillInBusy = true;
                    try { await runFilledCode(fresh, values, object); } finally { fillInBusy = false; }
                }
                return;
            }
            if (msg?.type === 'itemFav' && extContext) { await setFavorite(extContext.globalState, String(msg.id), !!msg.fav); postFillInList(); return; }
            if (msg?.type === 'itemDelete' && extContext) { await deleteEntry(extContext.globalState, String(msg.id)); postFillInList(); return; }
            if (msg?.type === 'itemSnippet' && extContext) {
                const e = getEntry(extContext.globalState, String(msg.id));
                if (!e) return;
                const name = await promptSaveSnippet(extContext, { code: e.code, cls: loadClass(e.cls), bodyKills: e.bodyKills });
                if (name) vscode.window.setStatusBarMessage(`IRIS Terminal: saved snippet "${name}"`, 5000);
                return;
            }
            if (msg?.type === 'historyClear' && extContext) {
                const n = getHistory(extContext.globalState).filter(e => !e.fav).length;
                if (n === 0) return;
                const ok = await vscode.window.showWarningMessage(`Clear the Fill-in history (${n} entr${n === 1 ? 'y' : 'ies'})? Favorites stay.`, { modal: true }, 'Clear History');
                if (ok !== 'Clear History') return;
                await clearHistory(extContext.globalState);
                postFillInList();
                return;
            }
            // "change" next to the terminal name: pick the terminal code from the tab runs in
            if (msg?.type === 'pickTerminal') {
                const s = await pickIrisSession();
                if (!s) return;
                panelSession = s;
                const cur = fillInState;
                if (cur && !cur.snippetEdit) {
                    cur.session = s;
                    cur.terminalName = s.terminal?.name ?? 'IRIS';
                    const target = cur.namespace;
                    cur.prefix = target && NS_RE.test(target) && target.toUpperCase() !== (s.lastKnownNS || '').toUpperCase() ? `zn "${target.toUpperCase()}" ` : '';
                }
                view.webview.postMessage({ type: 'target', text: cur?.session ? cur.terminalName : runTargetText(cur) });
                return;
            }
            // the empty box: Run
            if (msg?.type === 'runScratch') {
                const src = editedText(msg);
                if (src.trim() === '') { vscode.window.showInformationMessage('IRIS Terminal: nothing to run - paste or type some code first.'); return; }
                if (fillInBusy) return;
                fillInBusy = true;
                try {
                    const { st: fresh } = await stateForTabCode(src, undefined, undefined, {});
                    fillInState = fresh;
                    await runPlainCode(fresh, src, false);
                } finally { fillInBusy = false; }
                return;
            }
            // Save as snippet from the empty box
            if (msg?.type === 'saveSnippet' && !fillInState) {
                if (!extContext) return;
                const code = editedText(msg);
                if (code.trim() === '') return;
                const name = await promptSaveSnippet(extContext, { code });
                if (name) {
                    view.webview.postMessage({ type: 'saved', name });
                    vscode.window.setStatusBarMessage(`IRIS Terminal: saved snippet "${name}" - run it with "IRIS: Run Snippet"`, 6000);
                }
                return;
            }

            // typing in the code box: keep the "Running will kill ..." line up to date (the empty box too)
            if (msg?.type === 'editKills') {
                view.webview.postMessage({ type: 'editKillsResult', kills: killNotes(findGlobalKills(editedText(msg))) });
                return;
            }

            const st = fillInState;
            if (msg?.type === 'clear' || msg?.type === 'cancel') {
                await closeFillIn(true);
                if (st?.snippetEdit && extContext) await focusSnippet(extContext, st.snippetEdit.id);   // editing a snippet: back to the Snippets tab
                return;
            }
            if (!st) return;

            if (msg?.type === 'check') {
                const slot = st.analysis.slots.find(s => s.key === msg.key);
                if (!slot) return;
                const m = validateSlotAnswer(slot, String(msg.value ?? ''));
                view.webview.postMessage({
                    type: 'hint', key: msg.key, text: m?.message ?? '',
                    warn: m?.severity === vscode.InputBoxValidationSeverity.Warning
                });
                return;
            }

            // ---- edit mode ----
            // ✎ pressed: the code with what has been filled in so far, as plain text to edit (line breaks kept).
            if (msg?.type === 'editStart') {
                const answers = fillValuesToAnswers(st.analysis, msg.values ?? {});
                const text = applyAnswers(st.src, st.analysis, answers, objectFromMsg(st, msg));
                view.webview.postMessage({ type: 'editText', text, kills: killNotes(findGlobalKills(text)) });
                return;
            }
            // typing in edit mode: keep the "Running will kill ..." line up to date
            if (msg?.type === 'editKills') {
                view.webview.postMessage({ type: 'editKillsResult', kills: killNotes(findGlobalKills(editedText(msg))) });
                return;
            }
            // ✎ pressed again with changes: back to the fields, for the edited code
            if (msg?.type === 'edited') {
                await reloadFillIn(st, editedText(msg));
                return;
            }
            // Run (or Ctrl+Enter) while editing: send it, unless the edit brought in something new to fill in
            if (msg?.type === 'runEdited' && !fillInBusy && !st.snippetEdit) {
                fillInBusy = true;
                try {
                    const src = editedText(msg);
                    if (src.trim() === '') { vscode.window.showInformationMessage('IRIS Terminal: nothing to send.'); return; }
                    await runPlainCode(st, src, true);
                } finally {
                    fillInBusy = false;
                }
                return;
            }

            // ---- save as snippet: the code with its variables as written (no values) ----
            if (msg?.type === 'saveSnippet') {
                if (!extContext) return;
                const code = msg.editing ? editedText(msg) : st.src;
                if (code.trim() === '') return;
                const name = await promptSaveSnippet(extContext, {
                    code, cls: st.cls, bodyKills: st.bodyKills
                });
                if (name) {
                    view.webview.postMessage({ type: 'saved', name });
                    vscode.window.setStatusBarMessage(`IRIS Terminal: saved snippet "${name}" - run it with "IRIS: Run Snippet"`, 6000);
                }
                return;
            }

            // ---- editing a saved snippet: Save / Save and run ----
            if (msg?.type === 'snippetSave' && st.snippetEdit && extContext) {
                const code = editedText(msg);
                if (code.trim() === '') { vscode.window.showInformationMessage('IRIS Terminal: a snippet cannot be empty.'); return; }
                const updated = await updateSnippetCode(extContext, st.snippetEdit.id, code);
                await closeFillIn();
                if (!updated) { vscode.window.showWarningMessage('IRIS Terminal: that snippet no longer exists.'); return; }
                vscode.window.setStatusBarMessage(`IRIS Terminal: saved snippet "${updated.name}"`, 5000);
                if (msg.run) await runSnippet(updated);                    // ends in the terminal / Fill-in tab
                else await focusSnippet(extContext, updated.id);           // Save: back to the Snippets tab, on that snippet
                return;
            }

            if (msg?.type === 'submit' && !fillInBusy && !st.snippetEdit) {
                fillInBusy = true;
                try {
                    // which object the `..Method(` / `..Property` / `$this` uses should run on
                    const values: Record<string, string> = {};
                    for (const [k, v] of Object.entries(msg.values ?? {})) values[k] = String(v ?? '');
                    await runFilledCode(st, values, objectFromMsg(st, msg));
                } finally {
                    fillInBusy = false;
                }
            }
        });
    }
}

function getFillInNonce(): string {
    let out = '';
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    for (let i = 0; i < 32; i++) out += chars.charAt(Math.floor(Math.random() * chars.length));
    return out;
}

/** The Fill-in tab's page (exported for the tests). */
export function fillInHtml(nonce: string, cspSource: string): string {
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
    [hidden] { display: none !important; }
    body { margin: 0; padding: 0; color: var(--vscode-foreground); background: var(--vscode-panel-background, var(--vscode-editor-background)); font-family: var(--vscode-font-family); }
    .wrap { display: flex; flex-wrap: wrap; min-height: 100vh; }
    .left { flex: 999 1 460px; min-width: 0; padding: 8px 12px; box-sizing: border-box; }
    .right { flex: 1 1 280px; min-width: 0; max-width: 100%; display: flex; flex-direction: column; max-height: 100vh; box-sizing: border-box;
             border-left: 1px solid var(--vscode-panel-border, var(--vscode-editorGroup-border, rgba(128,128,128,.35))); }
    @media (max-width: 760px) { .right { border-left: 0; border-top: 1px solid var(--vscode-panel-border, rgba(128,128,128,.35)); max-height: none; } }
    .tabs { display: flex; padding: 0 6px; border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,.35)); flex: none; }
    .tabs button { background: none; color: var(--vscode-foreground); opacity: .7; border: 0; border-bottom: 2px solid transparent; border-radius: 0;
                   padding: 6px 9px 5px; font-size: 11px; letter-spacing: .04em; text-transform: uppercase; }
    .tabs button:hover { background: none; opacity: 1; }
    .tabs button[aria-selected="true"] { opacity: 1; border-bottom-color: var(--vscode-panelTitle-activeBorder, var(--vscode-focusBorder)); }
    .tabs .n { opacity: .7; margin-left: 4px; }
    .items { flex: 1; overflow: auto; padding: 3px 0; }
    .item { display: flex; align-items: center; gap: 4px; padding: 2px 6px 2px 8px; min-height: 24px; cursor: pointer; font-size: 12px; }
    .item:hover, .item:focus { background: var(--vscode-list-hoverBackground); outline: none; }
    .item:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
    .item .t { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--vscode-editor-font-family, monospace); }
    .item .nm { font-family: var(--vscode-font-family); font-weight: 600; margin-right: 6px; }
    .item .m { opacity: .65; white-space: nowrap; font-size: 11px; }
    .item .acts { display: none; gap: 1px; }
    .item:hover .acts, .item:focus-within .acts { display: flex; }
    .item:hover .m, .item:focus-within .m { display: none; }
    .ib { background: none; color: inherit; border: 0; padding: 1px 6px; border-radius: 3px; font-size: 12px; line-height: 18px; }
    .ib:hover { background: var(--vscode-toolbar-hoverBackground, rgba(90,93,94,.31)); }
    .ib:disabled { opacity: .45; cursor: default; background: none; }
    .star { color: var(--vscode-editorWarning-foreground, #cca700); padding: 1px 3px; }
    .star.off { color: inherit; opacity: .45; }
    .lfoot { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 4px 8px 4px 10px; font-size: 11px;
             border-top: 1px solid var(--vscode-panel-border, rgba(128,128,128,.35)); }
    .lfoot span { opacity: .7; }
    .lempty { padding: 10px 12px; opacity: .65; font-size: 12px; line-height: 1.5; }
    .pop { position: fixed; z-index: 10; max-width: min(560px, 92vw); max-height: 62vh; overflow: auto; box-sizing: border-box; pointer-events: none;
           background: var(--vscode-editorHoverWidget-background, var(--vscode-editor-background)); color: var(--vscode-editorHoverWidget-foreground, inherit);
           border: 1px solid var(--vscode-editorHoverWidget-border, var(--vscode-focusBorder)); border-radius: 3px; padding: 6px 10px;
           box-shadow: 0 2px 8px var(--vscode-widget-shadow, rgba(0,0,0,.36)); font-size: 12px; }
    .pop pre { margin: 0; font-family: var(--vscode-editor-font-family, monospace); font-size: var(--vscode-editor-font-size, 13px); white-space: pre; tab-size: 4; line-height: 1.45; }
    .pop .pm { margin-top: 6px; opacity: .8; line-height: 1.5; white-space: pre-line; }
    .link { background: none; border: 0; padding: 0 2px; color: var(--vscode-textLink-foreground); font-size: 12px; text-decoration: underline; }
    .link:hover { background: none; color: var(--vscode-textLink-activeForeground, var(--vscode-textLink-foreground)); }
    .ran { color: var(--vscode-testing-iconPassed, #73c991); }
    .head { font-size: 12px; opacity: .85; margin-bottom: 6px; }
    .peek {
        border-top: 1px solid var(--vscode-peekView-border, var(--vscode-focusBorder));
        border-bottom: 1px solid var(--vscode-peekView-border, var(--vscode-focusBorder));
        background: var(--vscode-peekViewEditor-background, var(--vscode-editor-background));
        padding: 8px 10px; overflow: auto; max-height: 60vh;
    }
    #code { margin: 0; font-family: var(--vscode-editor-font-family, monospace); font-size: var(--vscode-editor-font-size, 13px);
            line-height: 1.7; white-space: pre-wrap; word-break: break-word; tab-size: 4; }
    input {
        font: inherit; color: var(--vscode-input-foreground); background: var(--vscode-input-background);
        border: 1px solid var(--vscode-input-border, var(--vscode-focusBorder)); border-radius: 3px;
        padding: 0 3px; margin: 0 1px; box-sizing: content-box; outline: none; vertical-align: baseline; max-width: 80vw;
    }
    input::placeholder { color: var(--vscode-input-placeholderForeground); opacity: 1; }
    input:focus { border-color: var(--vscode-focusBorder); box-shadow: 0 0 0 1px var(--vscode-focusBorder); }
    input.mirror { background: transparent; border-style: dashed; cursor: default; }
    input.bad { border-color: var(--vscode-inputValidation-warningBorder, orange); }
    .info { min-height: 18px; margin-top: 6px; font-size: 12px; }
    .info .warn { color: var(--vscode-editorWarning-foreground, orange); }
    .bar { display: flex; gap: 8px; align-items: center; margin-top: 6px; }
    button { font: inherit; font-size: 12px; padding: 3px 12px; border: 1px solid transparent; border-radius: 2px; cursor: pointer;
             color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
    button:hover { background: var(--vscode-button-hoverBackground); }
    button.secondary { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
    .keys { margin-left: auto; font-size: 11px; opacity: .65; }
    .objrow { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin-bottom: 8px; font-size: 12px; }
    .objrow code, .objrow .static { font-family: var(--vscode-editor-font-family, monospace); }
    .objrow .static { opacity: .85; }
    select { font: inherit; color: var(--vscode-dropdown-foreground); background: var(--vscode-dropdown-background);
             border: 1px solid var(--vscode-dropdown-border, var(--vscode-focusBorder)); border-radius: 2px; padding: 2px 4px; }
    select:focus { outline: 1px solid var(--vscode-focusBorder); }
    .types { margin-top: 6px; font-size: 11px; opacity: .65; font-family: var(--vscode-editor-font-family, monospace); }
    .empty { opacity: .6; font-size: 12px; }
    .headrow { display: flex; align-items: center; gap: 6px; margin-bottom: 6px; }
    .headrow .head { flex: 1; margin-bottom: 0; }
    button.small { font-size: 11px; padding: 1px 8px; }
    .killmark { text-decoration: underline dotted var(--vscode-editorWarning-foreground, #cca700); text-decoration-thickness: 1px; text-underline-offset: 3px; }
    input.killin { border-bottom-style: dotted; border-bottom-color: var(--vscode-editorWarning-foreground, #cca700); }
    .killnote { font-size: 12px; opacity: .8; }
    .killnote code { font-family: var(--vscode-editor-font-family, monospace); }
    .note { font-size: 12px; margin-top: 6px; color: var(--vscode-editorInfo-foreground, var(--vscode-foreground)); }
    #editor { display: block; width: 100%; box-sizing: border-box; margin: 0; resize: vertical; min-height: 3em;
              font-family: var(--vscode-editor-font-family, monospace); font-size: var(--vscode-editor-font-size, 13px); line-height: 1.5; tab-size: 4;
              color: var(--vscode-input-foreground); background: var(--vscode-input-background);
              border: 1px solid var(--vscode-input-border, var(--vscode-focusBorder)); border-radius: 3px; padding: 4px 6px; outline: none; }
    #editor:focus { border-color: var(--vscode-focusBorder); }
    #editor::placeholder { color: var(--vscode-input-placeholderForeground); opacity: 1; }
</style>
</head>
<body>
<div class="wrap">
<div class="left">
<div id="idle" class="empty" hidden>Loading…</div>
<div id="main" hidden>
    <div class="headrow">
        <div class="head"><span id="head"></span> <button id="chg" class="link" title="Run sends the code to this IRIS terminal - pick another one">change terminal</button></div>
        <button id="snip" class="small secondary" title="Keep this code (variables left as they are) to run again with IRIS: Run Snippet">Save as snippet</button>
        <button id="edit" class="small secondary" title="Edit the code itself">&#9998; Edit</button>
    </div>
    <div class="objrow" id="objrow" hidden>
        <span>Object for <code id="objfor"></code>:</span>
        <select id="objmode" aria-label="How to get the object">
            <option value="var">Variable</option>
            <option value="new">%New</option>
            <option value="openid">%OpenId</option>
        </select>
        <span class="static" id="objpre"></span>
        <input id="objval" type="text" spellcheck="false" autocomplete="off">
        <span class="static" id="objpost"></span>
    </div>
    <div class="peek"><pre id="code"></pre><textarea id="editor" spellcheck="false" autocomplete="off" hidden></textarea></div>
    <div class="note" id="note" hidden></div>
    <div class="info" id="info"></div>
    <div class="types" id="types">type: 123 &middot; "text" &middot; [1,2] &middot; {"ID":1} &middot; name &middot; .byRef &middot; empty = keep as is</div>
    <div class="bar">
        <button id="go"></button>
        <button id="saverun" class="secondary" hidden>Save and run</button>
        <button id="cancel" class="secondary" title="Empty the box (History keeps what ran)">Clear</button>
        <span class="killnote" id="killnote"></span>
        <span class="keys" id="keys"></span>
    </div>
</div>
</div>
<aside class="right" aria-label="Favorites, History and Snippets">
    <div class="tabs" role="tablist">
        <button role="tab" data-tab="fav" aria-selected="false">Favorites<span class="n"></span></button>
        <button role="tab" data-tab="hist" aria-selected="true">History<span class="n"></span></button>
        <button role="tab" data-tab="snip" aria-selected="false">Snippets<span class="n"></span></button>
    </div>
    <div class="items" id="items" role="list"></div>
    <div class="lfoot" id="lfoot"></div>
</aside>
</div>
<div class="pop" id="pop" hidden></div>
<script nonce="${nonce}">
(function () {
    const vscode = acquireVsCodeApi();
    const main = document.getElementById('main');
    const idle = document.getElementById('idle');
    const code = document.getElementById('code');
    const editor = document.getElementById('editor');
    const info = document.getElementById('info');
    const note = document.getElementById('note');
    const types = document.getElementById('types');
    const killnote = document.getElementById('killnote');
    const editBtn = document.getElementById('edit');
    const snipBtn = document.getElementById('snip');
    const goBtn = document.getElementById('go');
    const saveRunBtn = document.getElementById('saverun');
    const keys = document.getElementById('keys');
    const objrow = document.getElementById('objrow');
    const objmode = document.getElementById('objmode');
    const objval = document.getElementById('objval');
    let objectData = null;
    let byKey = {};          // key -> inputs (the first one is the editable one)
    let firsts = [];
    let hints = {};
    let infoText = {};
    let runLabel = 'Run';
    // kills on globals: the ones written in the code (their text follows what is typed), the ones inside the called method
    let parts = [];          // { part, el } in order; el = the input for a variable piece
    let codeKills = [];
    let bodyKills = [];
    // edit mode
    let editing = false;
    let editOriginal = '';
    let editKills = [];
    let editTimer = 0;
    let editOnly = false;    // editing a saved snippet: Save / Save and run, no fields, nothing runs from here
    let scratch = false;     // the empty box: code pasted / typed here, Run sends it (fields first when it has variables)
    let headText = '';       // the header before "runs in ..."
    let target = '';         // where Run sends it
    const cancelBtn = document.getElementById('cancel');
    const chgBtn = document.getElementById('chg');
    const headEl = document.getElementById('head');
    function setHead() {
        headEl.textContent = editOnly ? headText : headText + (target ? ' \\u2014 runs in ' + target : '');
        chgBtn.hidden = editOnly;
    }

    function size(inp) {
        inp.style.width = (Math.max(inp.value.length, inp.placeholder.length, 1) + 1) + 'ch';
    }
    function showInfo(key) {
        info.textContent = '';
        const label = document.createElement('span');
        label.textContent = infoText[key] || '';
        info.appendChild(label);
        const h = hints[key];
        if (h && h.text) {
            const t = document.createElement('span');
            t.className = h.warn ? 'warn' : '';
            t.textContent = '  \\u2014  ' + h.text;
            info.appendChild(t);
        }
    }
    function currentValues() {
        const values = {};
        for (const key of Object.keys(byKey)) values[key] = byKey[key][0].value;
        return values;
    }
    function currentObject() {
        return objectData ? { mode: objmode.value, value: objmode.value === 'new' ? '' : objval.value } : undefined;
    }
    function saveSnippet(run) {
        vscode.postMessage({ type: 'snippetSave', text: editor.value, run: !!run });
    }
    function submit() {
        if (editOnly) { saveSnippet(false); return; }
        if (editing) { runEdited(); return; }
        const msg = { type: 'submit', values: currentValues() };
        const obj = currentObject();
        if (obj) msg.object = obj;
        vscode.postMessage(msg);
    }

    // ---- "Running will kill ..." next to the buttons ----
    function liveKillText(i) {
        let t = '';
        for (const p of parts) {
            if (p.part.kill !== i) continue;
            t += p.el ? (p.el.value.trim() || p.el.placeholder) : p.part.lit;
        }
        return t;
    }
    function killLabel(k, text) {
        if (k.indirect) return ['an indirect reference (', text, ')'];
        if (k.whole) return ['the whole global ', text, ''];
        return ['', text, ''];
    }
    function updateKillNote() {
        const items = [];
        if (editing) editKills.forEach(k => items.push(killLabel(k, k.text)));
        else codeKills.forEach((k, i) => items.push(killLabel(k, liveKillText(i))));
        bodyKills.forEach(k => {
            const l = killLabel(k, k.text);
            if (k.where) l[2] += ' (in ' + k.where + ')';
            items.push(l);
        });
        killnote.textContent = '';
        if (items.length === 0) return;
        killnote.appendChild(document.createTextNode('Running will kill '));
        const shown = items.slice(0, 3);
        shown.forEach((l, i) => {
            if (i > 0) killnote.appendChild(document.createTextNode(', '));
            if (l[0]) killnote.appendChild(document.createTextNode(l[0]));
            const c = document.createElement('code');
            c.textContent = l[1];
            killnote.appendChild(c);
            if (l[2]) killnote.appendChild(document.createTextNode(l[2]));
        });
        if (items.length > shown.length) killnote.appendChild(document.createTextNode(' and ' + (items.length - shown.length) + ' more'));
    }

    // ---- the "Object for ..." row (only when the code uses ..Method( / ..Property / $this on an instance) ----
    function objFocusables() {
        const list = [];
        if (objectData) {
            list.push(objmode);
            if (!objval.hidden) list.push(objval);
        }
        return list.concat(firsts);
    }
    function showObjInfo() {
        if (!objectData) return;
        info.textContent = '';
        const d = objectData;
        const mode = objmode.value;
        const t = document.createElement('span');
        const many = d.count > 1;
        if (mode === 'var') {
            const v = objval.value.trim() || 'obj';
            t.textContent = 'Uses the object in ' + v + ':  ' + v + '.…' + '   (type the variable that holds the object)';
        } else if (mode === 'new') {
            t.textContent = many
                ? 'Created once: set obj=##class(' + d.className + ').%New()  — then obj.… (used ' + d.count + '×)'
                : '##class(' + d.className + ').%New().…';
        } else {
            const id = objval.value.trim() || '…';
            t.textContent = many
                ? 'Opened once: set obj=##class(' + d.className + ').%OpenId(' + id + ')  — then obj.… (used ' + d.count + '×)'
                : '##class(' + d.className + ').%OpenId(' + id + ').…';
        }
        info.appendChild(t);
    }
    function syncObjMode() {
        const mode = objmode.value;
        const d = objectData;
        objval.hidden = mode === 'new';
        document.getElementById('objpre').textContent = mode === 'openid' ? '##class(' + d.className + ').%OpenId(' : (mode === 'new' ? '##class(' + d.className + ').%New()' : '');
        document.getElementById('objpost').textContent = mode === 'openid' ? ')' : '';
        objval.placeholder = mode === 'openid' ? 'Id' : 'obj';
        objval.style.width = (mode === 'openid' ? 12 : 14) + 'ch';
    }
    function bindObjectRow() {
        for (const el of [objmode, objval]) {
            el.addEventListener('focus', () => { if (el === objval) objval.select(); showObjInfo(); });
            el.addEventListener('keydown', (e) => {
                if (e.ctrlKey || e.metaKey) return;              // Ctrl+Enter: handled for the whole view below
                const list = objFocusables();
                const i = list.indexOf(el);
                if (e.key === 'Enter') {
                    e.preventDefault();
                    if (i < list.length - 1) list[i + 1].focus(); else submit();
                } else if (e.key === 'Escape') {
                    e.preventDefault();
                    vscode.postMessage({ type: 'escape' });
                }
            });
        }
        objmode.addEventListener('change', () => { syncObjMode(); showObjInfo(); if (!objval.hidden) objval.focus(); });
        objval.addEventListener('input', showObjInfo);
    }
    bindObjectRow();

    function keysText() {
        if (editOnly) return 'Enter: new line \\u00b7 Ctrl+S / Ctrl+Enter: save \\u00b7 Esc: cancel';
        if (scratch) return 'Enter: new line \\u00b7 Tab: indent \\u00b7 Ctrl+Enter: run \\u00b7 Esc: back to the editor';
        if (editing) return 'Enter: new line \\u00b7 Ctrl+Enter: ' + runLabel.toLowerCase() + ' \\u00b7 Esc: back to the fields (drops the edits)';
        if (firsts.length === 0 && !objectData) return 'Enter / Ctrl+Enter: ' + runLabel.toLowerCase() + ' \\u00b7 Esc: back to the editor';
        return 'Tab / Enter: next \\u00b7 Shift+Tab: back \\u00b7 Enter on the last: ' + runLabel.toLowerCase() + ' \\u00b7 Ctrl+Enter: ' + runLabel.toLowerCase() + ' \\u00b7 Esc: back to the editor';
    }
    let wantFocus = false;      // the code arrived while the tab did not have the focus: put the cursor in it once it does
    window.addEventListener('focus', () => { if (wantFocus) { wantFocus = false; focusStart(); } });
    function focusStart() {
        if (objectData) { objval.hidden ? objmode.focus() : objval.focus(); showObjInfo(); }   // the object comes first
        else if (firsts.length) firsts[0].focus();
        else goBtn.focus();
    }

    // ---- edit mode: the code as plain text ----
    function autosize() {
        editor.style.height = 'auto';
        editor.style.height = Math.min(editor.scrollHeight + 4, Math.round(window.innerHeight * 0.6)) + 'px';
    }
    function showEditMode(on) {
        editing = on;
        editor.hidden = !on;
        code.hidden = on;
        types.hidden = on;
        objrow.hidden = on || !objectData;
        info.textContent = '';
        editBtn.innerHTML = on ? '&#9998; Done' : '&#9998; Edit';
        editBtn.title = on ? 'Back to the fields (for the edited code)' : 'Edit the code itself';
        keys.textContent = keysText();
        updateKillNote();
    }
    function startEdit() {
        const msg = { type: 'editStart', values: currentValues() };
        const obj = currentObject();
        if (obj) msg.object = obj;
        vscode.postMessage(msg);                       // answered with 'editText'
    }
    function leaveEdit() {                             // Esc / Done without changes: back to the fields as they were
        clearTimeout(editTimer);
        if (editOnly) { vscode.postMessage({ type: 'cancel' }); return; }
        if (scratch) { vscode.postMessage({ type: 'escape' }); return; }   // the empty box: Esc goes back to the editor
        showEditMode(false);
        focusStart();
    }
    function finishEdit() {
        if (editor.value === editOriginal) { leaveEdit(); return; }
        vscode.postMessage({ type: 'edited', text: editor.value });   // answered with a new 'load'
    }
    function runEdited() {
        if (editOnly) { saveSnippet(false); return; }
        if (scratch) { vscode.postMessage({ type: 'runScratch', text: editor.value }); return; }
        vscode.postMessage({ type: 'runEdited', text: editor.value });
    }
    editBtn.addEventListener('click', () => { if (editing) finishEdit(); else startEdit(); });
    editor.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); e.stopPropagation(); runEdited(); return; }
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); leaveEdit(); return; }
        if ((e.key === 's' || e.key === 'S') && (e.ctrlKey || e.metaKey)) { e.preventDefault(); e.stopPropagation(); if (editOnly) saveSnippet(false); return; }
        if (e.key === 'Tab' && !e.shiftKey) {          // a tab character, as in an editor
            e.preventDefault();
            const a = editor.selectionStart, z = editor.selectionEnd;
            editor.setRangeText('\t', a, z, 'end');
            editor.dispatchEvent(new Event('input'));
        }
    });
    editor.addEventListener('input', () => {
        autosize();
        clearTimeout(editTimer);
        editTimer = setTimeout(() => vscode.postMessage({ type: 'editKills', text: editor.value }), 250);
    });

    snipBtn.addEventListener('click', () => {
        vscode.postMessage(editing ? { type: 'saveSnippet', editing: true, text: editor.value } : { type: 'saveSnippet', editing: false });
    });

    function showScratch(m) {
        scratch = true; editOnly = false;
        objectData = null; byKey = {}; firsts = []; hints = {}; infoText = {}; parts = []; codeKills = []; bodyKills = []; editKills = [];
        code.textContent = ''; info.textContent = ''; note.textContent = ''; note.hidden = true; objrow.hidden = true;
        runLabel = 'Run'; goBtn.textContent = 'Run';
        editBtn.hidden = true; snipBtn.hidden = false; saveRunBtn.hidden = true; cancelBtn.textContent = 'Clear';
        headText = 'Paste or type code to run';
        target = m.target || '';
        setHead();
        idle.hidden = true; main.hidden = false;
        editor.value = ''; editOriginal = '';
        editor.placeholder = 'Paste or type ObjectScript code here. Run (Ctrl+Enter) sends it; variables get fields first.';
        showEditMode(true);
        autosize();
        if (m.focus) editor.focus();
    }

    function render(data) {
        scratch = false;
        editor.placeholder = '';
        code.textContent = '';
        info.textContent = '';
        byKey = {}; firsts = []; hints = {}; infoText = data.info || {};
        parts = [];
        codeKills = data.kills || [];
        bodyKills = data.bodyKills || [];
        runLabel = data.runLabel;
        objectData = data.object || null;
        if (objectData) {
            objmode.value = 'var';
            objval.value = '';
            document.getElementById('objfor').textContent = objectData.uses.join(', ') + (objectData.count > objectData.uses.length ? ', …' : '');
            if (data.initialObject) objmode.value = data.initialObject.mode;      // from History: the object it ran with
            syncObjMode();
            if (data.initialObject && data.initialObject.mode !== 'new') objval.value = data.initialObject.value || '';
        }
        goBtn.textContent = data.runLabel;
        note.textContent = data.note || '';
        note.hidden = !data.note;

        for (const p of data.parts) {
            if (p.lit !== undefined) {
                if (p.kill !== undefined) {
                    const m = document.createElement('span');
                    m.className = 'killmark';
                    m.title = 'kill on a global';
                    m.textContent = p.lit;
                    code.appendChild(m);
                } else {
                    code.appendChild(document.createTextNode(p.lit));
                }
                parts.push({ part: p, el: null });
                continue;
            }
            const inp = document.createElement('input');
            inp.type = 'text';
            inp.spellcheck = false;
            inp.autocomplete = 'off';
            inp.placeholder = p.text;
            inp.value = (data.initial && data.initial[p.key]) || '';
            inp.dataset.key = p.key;
            if (p.kill !== undefined) inp.classList.add('killin');
            (byKey[p.key] = byKey[p.key] || []).push(inp);
            if (p.first) {
                firsts.push(inp);
            } else {
                inp.classList.add('mirror');
                inp.readOnly = true;
                inp.tabIndex = -1;
                const first = byKey[p.key][0];
                inp.addEventListener('focus', () => first.focus());
            }
            size(inp);
            code.appendChild(inp);
            parts.push({ part: p, el: inp });
        }

        for (const inp of firsts) {
            const key = inp.dataset.key;
            inp.addEventListener('focus', () => { inp.select(); showInfo(key); });
            inp.addEventListener('input', () => {
                for (const other of byKey[key]) { other.value = inp.value; size(other); }
                vscode.postMessage({ type: 'check', key, value: inp.value });
                updateKillNote();
            });
            inp.addEventListener('keydown', (e) => {
                if (e.ctrlKey || e.metaKey) return;              // Ctrl+Enter: handled for the whole view below
                const list = objFocusables();
                const i = list.indexOf(inp);
                if (e.key === 'Enter') {
                    e.preventDefault();
                    if (i < list.length - 1) list[i + 1].focus(); else submit();
                } else if (e.key === 'Escape') {
                    e.preventDefault();
                    vscode.postMessage({ type: 'escape' });
                }
            });
            if (inp.value) vscode.postMessage({ type: 'check', key, value: inp.value });
        }

        const fields = firsts.length > 0 || !!objectData;
        editOnly = !!data.editOnly;
        editBtn.hidden = editOnly;
        snipBtn.hidden = editOnly;
        saveRunBtn.hidden = !editOnly;
        target = data.terminal || data.target || '';
        headText = editOnly ? 'Editing snippet: ' + data.snippetName
            : (fields ? 'Fill in the variables' : 'Check the code');
        setHead();
        cancelBtn.textContent = editOnly ? 'Cancel' : 'Clear';
        idle.hidden = true;
        main.hidden = false;
        if (editOnly) {
            goBtn.textContent = 'Save';
            editor.value = data.editText || '';
            editOriginal = editor.value;
            editKills = data.kills || [];
            codeKills = [];
            showEditMode(true);
            autosize();
            editor.focus();
            return;
        }
        editOriginal = '';
        editor.value = '';
        showEditMode(false);
        focusStart();
        wantFocus = !document.hasFocus();       // not focused yet: again when the tab gets the focus
    }

    window.addEventListener('message', (ev) => {
        const m = ev.data;
        if (!m) return;
        if (m.type === 'focusStart') { if (!main.hidden && !scratch && !editOnly && !editing) { focusStart(); wantFocus = !document.hasFocus(); } }
        else if (m.type === 'load') render(m);
        else if (m.type === 'scratch') showScratch(m);
        else if (m.type === 'list') { list = { history: m.history || [], snippets: m.snippets || [] }; renderList(); }
        else if (m.type === 'target') { target = m.text || ''; setHead(); }
        else if (m.type === 'ran') {
            info.textContent = '';
            const ok = document.createElement('span');
            ok.className = 'ran';
            ok.textContent = '\\u2713 Ran in ' + m.terminal + (m.ns ? ' (' + m.ns + ')' : '') + ' at ' + m.time;
            info.appendChild(ok);
            info.appendChild(document.createTextNode(scratch ? '  \\u2014  kept in History' : '  \\u2014  change a value and run again, or Clear'));
            target = m.terminal; setHead();
        }
        else if (m.type === 'hint') {
            hints[m.key] = m;
            for (const inp of byKey[m.key] || []) inp.classList.toggle('bad', !!m.warn);
            const a = document.activeElement;
            if (a && a.dataset && a.dataset.key === m.key) showInfo(m.key);
        }
        else if (m.type === 'editText') {
            editor.value = m.text;
            editOriginal = m.text;
            editKills = m.kills || [];
            showEditMode(true);
            autosize();
            editor.focus();
        }
        else if (m.type === 'editKillsResult') {
            if (!editing) return;
            editKills = m.kills || [];
            updateKillNote();
        }
        else if (m.type === 'saved') {
            snipBtn.textContent = 'Saved \\u2713';
            setTimeout(() => { snipBtn.textContent = 'Save as snippet'; }, 1500);
        }
    });

    // Ctrl+Enter runs from anywhere in the view; Esc on a button cancels (on a field it is handled there)
    document.addEventListener('keydown', (e) => {
        if (main.hidden) return;
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); return; }
        if ((e.key === 's' || e.key === 'S') && (e.ctrlKey || e.metaKey) && editOnly) { e.preventDefault(); saveSnippet(false); return; }
        if (e.key === 'Escape' && editing) { e.preventDefault(); leaveEdit(); return; }   // (in the text box it is handled there)
        if (e.key === 'Escape') {
            const t = e.target;
            if (t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA')) return;
            e.preventDefault();
            vscode.postMessage({ type: 'escape' });
        }
    });

    goBtn.addEventListener('click', submit);
    saveRunBtn.addEventListener('click', () => saveSnippet(true));
    cancelBtn.addEventListener('click', () => vscode.postMessage({ type: editOnly ? 'cancel' : 'clear' }));
    chgBtn.addEventListener('click', () => vscode.postMessage({ type: 'pickTerminal' }));

    // ---- the list on the right: Favorites | History | Snippets ----
    const itemsEl = document.getElementById('items');
    const lfoot = document.getElementById('lfoot');
    const pop = document.getElementById('pop');
    let list = { history: [], snippets: [] };
    let tab = (vscode.getState() || {}).tab || 'hist';
    let popTimer = 0;
    function setTab(t) {
        tab = t;
        const s = vscode.getState() || {};
        s.tab = t;
        vscode.setState(s);
        renderList();
    }
    for (const b of document.querySelectorAll('.tabs button')) b.addEventListener('click', () => setTab(b.dataset.tab));
    function when(ms) {
        const d = new Date(ms), now = new Date();
        const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        return d.toDateString() === now.toDateString() ? hm : d.toLocaleDateString([], { day: 'numeric', month: 'short' }) + ' ' + hm;
    }
    function btn(text, title, onClick, cls) {
        const b = document.createElement('button');
        b.className = 'ib' + (cls ? ' ' + cls : '');
        b.textContent = text;
        b.title = title;
        b.setAttribute('aria-label', title);
        b.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
        return b;
    }
    function hidePop() { clearTimeout(popTimer); pop.hidden = true; }
    function showPop(row, it, kind) {
        clearTimeout(popTimer);
        popTimer = setTimeout(() => {
            pop.textContent = '';
            const pre = document.createElement('pre');
            pre.textContent = it.code;
            pop.appendChild(pre);
            const lines = [];
            if (kind === 'h') {
                if (it.values.length) lines.push('with ' + it.values.map(v => v[0] + ' = ' + v[1]).join(' \\u00b7 '));
                if (it.object) lines.push('object: ' + it.object);
                lines.push('ran ' + when(it.at) + (it.ns ? ' in ' + it.ns : '') + (it.terminal ? ' on ' + it.terminal : '') + (it.runs > 1 ? ' \\u00b7 ' + it.runs + ' runs' : ''));
            } else {
                lines.push('Snippet \\u201c' + it.name + '\\u201d \\u00b7 asks which namespace when it runs');
            }
            const pm = document.createElement('div');
            pm.className = 'pm';
            pm.textContent = lines.join('\\n');
            pop.appendChild(pm);
            pop.hidden = false;
            const r = row.getBoundingClientRect();
            const w = pop.offsetWidth, h = pop.offsetHeight;
            let x = r.left - w - 6;                                        // left of the list, next to the row
            const beside = x >= 4;
            if (!beside) x = Math.max(4, Math.min(r.left, window.innerWidth - w - 4));
            let y = beside ? r.top : r.bottom + 4;                         // under the row when it cannot go beside it
            if (y + h > window.innerHeight - 4) y = Math.max(4, window.innerHeight - h - 4);
            pop.style.left = x + 'px';
            pop.style.top = y + 'px';
        }, 250);
    }
    function renderList() {
        const favs = list.history.filter(e => e.fav);
        const counts = { fav: favs.length, hist: list.history.length, snip: list.snippets.length };
        for (const b of document.querySelectorAll('.tabs button')) {
            b.setAttribute('aria-selected', String(b.dataset.tab === tab));
            b.querySelector('.n').textContent = counts[b.dataset.tab] ? String(counts[b.dataset.tab]) : '';
        }
        hidePop();
        itemsEl.textContent = '';
        const kind = tab === 'snip' ? 's' : 'h';
        const rows = tab === 'fav' ? favs : tab === 'hist' ? list.history : list.snippets;
        if (rows.length === 0) {
            const e = document.createElement('div');
            e.className = 'lempty';
            e.textContent = tab === 'fav' ? 'Star \\u2606 a History entry to keep it here. Favorites stay when the history is cleared.'
                : tab === 'hist' ? 'Code you run from this tab shows here: filled in and run, or pasted here and run.'
                : 'No snippets yet. Save as snippet keeps the code that is in the box.';
            itemsEl.appendChild(e);
        }
        for (const it of rows) {
            const row = document.createElement('div');
            row.className = 'item';
            row.tabIndex = 0;
            row.setAttribute('role', 'listitem');
            if (kind === 'h') row.appendChild(btn(it.fav ? '\\u2605' : '\\u2606', it.fav ? 'Remove from Favorites' : 'Add to Favorites',
                () => vscode.postMessage({ type: 'itemFav', id: it.id, fav: !it.fav }), 'star' + (it.fav ? '' : ' off')));
            const t = document.createElement('span');
            t.className = 't';
            if (kind === 's') { const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = it.name; t.appendChild(nm); }
            t.appendChild(document.createTextNode(it.title));
            row.appendChild(t);
            if (kind === 'h') {
                const m = document.createElement('span');
                m.className = 'm';
                m.textContent = when(it.at) + (it.ns ? ' \\u00b7 ' + it.ns : '') + (it.runs > 1 ? ' \\u00b7 ' + it.runs + '\\u00d7' : '');
                row.appendChild(m);
            }
            const acts = document.createElement('span');
            acts.className = 'acts';
            acts.appendChild(btn('\\u25b6', kind === 'h' ? 'Run it again now (same values)' : 'Run it now (fill-in first when it has variables)',
                () => vscode.postMessage({ type: 'itemRun', kind, id: it.id })));
            if (kind === 'h') {
                acts.appendChild(btn('+', 'Add to Snippets', () => vscode.postMessage({ type: 'itemSnippet', id: it.id })));
                acts.appendChild(btn('\\u00d7', 'Delete from History', () => vscode.postMessage({ type: 'itemDelete', id: it.id })));
            }
            row.appendChild(acts);
            const load = () => { hidePop(); vscode.postMessage({ type: 'itemLoad', kind, id: it.id }); };
            row.addEventListener('click', load);
            row.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target === row) { e.preventDefault(); load(); } });
            row.addEventListener('mouseenter', () => showPop(row, it, kind));
            row.addEventListener('mouseleave', hidePop);
            row.addEventListener('focus', () => showPop(row, it, kind));
            row.addEventListener('blur', hidePop);
            itemsEl.appendChild(row);
        }
        lfoot.textContent = '';
        const note = document.createElement('span');
        if (tab === 'hist') {
            const plain = list.history.filter(e => !e.fav).length;
            note.textContent = list.history.length ? list.history.length + ' kept' : '';
            lfoot.appendChild(note);
            const c = btn('Clear history', 'Delete the History (Favorites stay)', () => vscode.postMessage({ type: 'historyClear' }));
            c.disabled = plain === 0;
            lfoot.appendChild(c);
        } else {
            note.textContent = tab === 'fav' ? 'Favorites stay when the history is cleared' : 'Rename, edit and delete them in the Snippets tab';
            lfoot.appendChild(note);
        }
    }
    renderList();
    vscode.postMessage({ type: 'ready' });
})();
</script>
</body>
</html>`;
}

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// Finds the Data Inspector's own tab (if it's currently open) across all tab groups/windows.
// Returns undefined if it can't be found (e.g. the panel was just disposed).
function findViewerTab(): vscode.Tab | undefined {
    for (const group of vscode.window.tabGroups.all) {
        for (const tab of group.tabs) {
            if (tab.input instanceof vscode.TabInputWebview && tab.input.viewType.includes('globalViewer')) {
                return tab;
            }
        }
    }
    return undefined;
}

// Tells the webview whether its tab is still a preview tab, so it can show/hide its pin icon.
function updateViewerPinnedState() {
    if (!viewerPanel) return;
    const tab = findViewerTab();
    if (tab) viewerPanel.webview.postMessage({ command: 'previewState', isPreview: !!tab.isPreview });
}

// A brand-new tab opens as a "preview" tab (italic title, silently replaced by the next
// preview-opened editor) until something explicitly keeps it. `workbench.action.keepEditor` only
// acts on whatever VS Code currently considers the active editor pane, and `panel.reveal()` gives no
// promise to await before that registers — so a single fire-and-forget attempt right after reveal
// can still lose that race. This instead checks the tab's REAL state via the Tabs API after each
// attempt (rather than hoping one call landed in time) and keeps retrying with backoff until it
// actually reports not-preview, or it runs out of attempts.
async function ensureViewerTabKept(terminalToRestore: vscode.Terminal | undefined) {
    const delaysMs = [0, 80, 250, 600];
    for (const delay of delaysMs) {
        if (delay > 0) await sleep(delay);
        try { await vscode.commands.executeCommand('workbench.action.keepEditor'); } catch { /* command missing on very old VS Code */ }
        const tab = findViewerTab();
        if (tab && tab.isPreview === false) break; // confirmed — stop retrying
    }
    if (terminalToRestore) terminalToRestore.show(false);
    updateViewerPinnedState();
}

function createViewerPanel(column: vscode.ViewColumn = vscode.ViewColumn.Two): vscode.WebviewPanel {
    const panel = vscode.window.createWebviewPanel(
        'globalViewer',          // the view type stays, so a tab and saved captures from before the rename carry over
        'Data Inspector',
        { viewColumn: column, preserveFocus: column === vscode.ViewColumn.Active },
        {
            enableScripts: true,
            retainContextWhenHidden: true
        }
    );
    viewerPanelReady = false;
    queuedViewerAdds = [];
    wireViewerPanel(panel);
    return panel;
}

function wireViewerPanel(panel: vscode.WebviewPanel) {
    panel.webview.onDidReceiveMessage(message => {
        if (message.command === 'pinTab') {
            ensureViewerTabKept(undefined);
        } else if (message.command === 'openJson') {
            openJsonDocument(String(message.title || ''), String(message.text || ''));
        } else if (message.command === 'moveToNewWindow') {
            vscode.commands.executeCommand('workbench.action.moveEditorToNewWindow');
        } else if (message.command === 'ready') {
            // Briefly give the panel real focus (removing all ambiguity about which editor is
            // "active" before pinning it), then hand focus straight back to whatever terminal the
            // user was in, so nothing visibly changes for them beyond the tab losing its italics.
            const terminalToRestore = pendingKeepEditorTerminal;
            pendingKeepEditorTerminal = undefined;
            panel.reveal(undefined, false);
            void ensureViewerTabKept(terminalToRestore);
            // The fresh webview's script has registered its message listener — safe to hydrate it
            // now. Send the durable snapshot first (once it has been read from its file), then flush
            // anything that tried to arrive while this panel was still loading (see showInWebview).
            void viewerStateLoaded.then(() => {
                if (viewerPanel !== panel) return;
                viewerPanelReady = true;
                panel.webview.postMessage({ command: 'initEntries', ...lastKnownViewerState });
                queuedViewerAdds.forEach(add => panel.webview.postMessage({ command: 'addEntry', ...add }));
                queuedViewerAdds = [];
            });
        } else if (message.command === 'syncState') {
            lastKnownViewerState = sanitizeViewerState(message);
            viewerStore?.save(lastKnownViewerState);
        }
    });
    panel.onDidDispose(() => {
        if (viewerPanel === panel) { viewerPanel = undefined; viewerPanelReady = false; queuedViewerAdds = []; }
    });
    panel.webview.html = getWebviewContent(panel.webview.cspSource);
}

// Lets VS Code recreate the Data Inspector after the window reloads while the tab was open. The
// panel is hydrated the same way a freshly-created one is (see the 'ready' handler above), from the
// durable extension-side snapshot rather than relying on the webview's own transient state.
function registerViewerPanelSerializer(context: vscode.ExtensionContext) {
    if (!vscode.window.registerWebviewPanelSerializer) return;
    context.subscriptions.push(
        vscode.window.registerWebviewPanelSerializer('globalViewer', {
            deserializeWebviewPanel: async (panel: vscode.WebviewPanel) => {
                panel.webview.options = { enableScripts: true };
                viewerPanel = panel;
                viewerPanelReady = false;
                queuedViewerAdds = [];
                wireViewerPanel(panel);
            }
        })
    );
}

/** Ctrl+Click on a variable / global in a command line: types the command that prints it at the prompt (a local
 *  only exists in this terminal's process, so it has to be printed here) and opens the result when it comes back.
 *  Only at an empty prompt, so it never types into a running program or over text being typed. */
function startInspect(session: IrisSession, tok: CmdToken) {
    if (!session.client || !session.isAlive) { vscode.window.showWarningMessage('IRIS Terminal: this terminal is not connected.'); return; }
    if (!session.output.atPrompt()) {
        vscode.window.showInformationMessage('IRIS Terminal: the terminal is busy or has text typed at the prompt. Finish or clear it, then click again.');
        return;
    }
    // A local: zw prints it whole (a dynamic object as JSON, an array with its subscripts, an object's properties).
    // A global: only that node's value (never zw: a whole global can be huge).
    const cmd = tok.kind === 'local'
        ? 'zw ' + tok.ref
        : 'w ' + '"' + (tok.ref + '=').replace(/"/g, '""') + '",$g(' + tok.ref + ',"<undefined>"),!';
    session.pendingInspect = { cmd, token: tok, until: Date.now() + 20000 };
    session.terminal?.show(true);
    session.client.write(encodeInput(cmd + '\r', session.encoding));
}

/** The output of a command typed by startInspect has come back: open it, or say why there is nothing to open. */
function finishInspect(session: IrisSession, closed: { cmd: string; lines: string[]; block?: OutputBlock }) {
    const p = session.pendingInspect;
    if (!p) return;
    if (Date.now() > p.until) { session.pendingInspect = undefined; return; }
    if (closed.cmd.replace(/\s+/g, ' ').trim() !== p.cmd.replace(/\s+/g, ' ').trim()) return;   // some other command
    session.pendingInspect = undefined;
    const terminal = session.terminal;
    const err = closed.lines.find(l => /^<[A-Z ]+>/.test(l.trim()));
    if (err) { vscode.window.showWarningMessage('IRIS Terminal: ' + p.token.ref + ' could not be read: ' + err.trim()); return; }
    if (p.token.kind === 'local') {
        if (!closed.block || !closed.lines.length) { vscode.window.showInformationMessage('IRIS Terminal: ' + p.token.ref + ' is not defined in this terminal.'); return; }
        if (terminal) openCaptureInViewer(terminal, closed.block, 0);
        return;
    }
    const text = closed.lines.join('\n');
    const head = p.token.ref + '=';
    if (!text.startsWith(head)) { vscode.window.showWarningMessage('IRIS Terminal: unexpected output for ' + p.token.ref + '.'); return; }
    const value = text.slice(head.length);
    if (value === '<undefined>') {
        vscode.window.showInformationMessage('IRIS Terminal: ' + p.token.ref + ' has no value (it may only have nodes below it - Global Watch shows those).');
        return;
    }
    // Written with w, so the value is exactly as stored (not zw's quoted form): sent as is.
    showInWebview(terminal?.name || 'IRIS Server', p.token.ref, value, new Date().toLocaleTimeString());
}

/** A clicked terminal line "^global(subs)=value" -> a Data Inspector entry. The raw value is sent as is; the webview
 *  splits it by whichever delimiter the user picks (default '*'), or shows it as a tree when it is JSON. */
function openLineInViewer(terminal: vscode.Terminal | undefined, line: string) {
    const rawLine = line.trim();
    const eqIndex = rawLine.indexOf('=');
    const globalName = eqIndex >= 0 ? rawLine.slice(0, eqIndex).trim() : 'Global Reference';
    const valuePart = vtLineValue(eqIndex >= 0 ? rawLine.slice(eqIndex + 1).trim() : rawLine);
    showInWebview(terminal?.name || 'IRIS Server', globalName, valuePart, new Date().toLocaleTimeString());
}

// ---- runtime error locations -------------------------------------------------------------------

/** The isfs address of a document on the terminal's server / namespace: through a workspace folder of that server and
 *  namespace when there is one (same tabs as when you open it yourself), else read-only straight from the server. */
function serverDocUri(session: IrisSession, docName: string): vscode.Uri {
    const ns = (session.lastKnownNS || session.initialNamespace || '').toLowerCase();
    const folder = (vscode.workspace.workspaceFolders ?? []).find(f => {
        if (!f.uri.scheme.startsWith('isfs')) return false;
        const [server, fns] = f.uri.authority.toLowerCase().split(':');
        const qns = (new URLSearchParams(f.uri.query).get('ns') || '').toLowerCase();
        return server === session.serverId.toLowerCase() && (fns || qns) === ns;
    });
    if (folder) return vscode.Uri.joinPath(folder.uri.with({ query: '' }), docPath(docName));
    return vscode.Uri.parse(`isfs-readonly://${session.serverId.toLowerCase()}:${ns}/${docPath(docName)}`);
}

async function revealLine(uri: vscode.Uri, line: number, note?: string) {
    const doc = await vscode.workspace.openTextDocument(uri);
    const l = Math.max(0, Math.min(line, doc.lineCount - 1));
    const editor = await vscode.window.showTextDocument(doc, { preview: false, selection: new vscode.Range(l, 0, l, doc.lineAt(l).text.length) });
    editor.revealRange(new vscode.Range(l, 0, l, 0), vscode.TextEditorRevealType.InCenter);
    if (note) vscode.window.setStatusBarMessage(note, 8000);
}

/** <ERROR>label+offset^routine -> the INT code that ran, at that exact line. When the server does not keep the INT
 *  (a class compiled without "k"), the class method instead, at the line it most likely is. */
async function openErrorLocation(session: IrisSession, e: ErrorLocation) {
    const where = `${e.label}+${e.offset}^${e.routine}`;
    const intUri = serverDocUri(session, intDocName(e.routine));
    try {
        const doc = await vscode.workspace.openTextDocument(intUri);
        const lines = doc.getText().split(/\r?\n/);
        const line = intLineOf(lines, e.label, e.offset);
        if (line < 0) {
            await revealLine(intUri, 0);
            vscode.window.showWarningMessage(`IRIS Terminal: label ${e.label} is not in ${intDocName(e.routine)} any more (was it changed and compiled since?).`);
            return;
        }
        await revealLine(intUri, line, `$(debug-stackframe) ${where}`);
        return;
    } catch {
        // no INT on the server: fall back to the class
    }
    const cls = classOfRoutine(e.routine);
    if (cls && e.label) {
        const clsUri = serverDocUri(session, cls + '.cls');
        try {
            const doc = await vscode.workspace.openTextDocument(clsUri);
            const line = classLineOf(doc.getText().split(/\r?\n/), e.label, e.offset);
            if (line >= 0) {
                await revealLine(clsUri, line);
                vscode.window.showInformationMessage(`IRIS Terminal: ${intDocName(e.routine)} is not kept on the server (the class was compiled without "k"), so this is ${e.label.replace(/^z/, '')}+${e.offset} in the class - most likely the right line, but not certain.`);
                return;
            }
        } catch { /* fall through */ }
    }
    vscode.window.showWarningMessage(`IRIS Terminal: could not open ${intDocName(e.routine)} on ${session.serverId} / ${session.lastKnownNS} for ${where}.`);
}

function longLineLinksEnabled(): boolean {
    return vscode.workspace.getConfiguration('iris-terminal').get<boolean>('longLineLinks', true);
}

function showInWebview(server: string, global: string, value: string, time: string) {
    showViewerEntry({ server, global, value, time });
}

/** A zw output (or a written JSON) from the terminal -> one Data Inspector entry with its tree, opened on the
 *  variable of the clicked line (lineIndex -1: nothing in particular). */
function openCaptureInViewer(terminal: vscode.Terminal, block: OutputBlock, lineIndex: number) {
    const server = terminal.name || 'IRIS Server';
    const time = new Date().toLocaleTimeString();
    const value = (block.truncated ? '(output cut at 2 MB)\n' : '') + block.lines.join('\n');
    if (block.kind === 'json') {
        // w obj.%ToJSON(): the paths start at what was written (obj.data...).
        const expr = /(?:^|\s)(?:w|write)\s+(.+?)\.%ToJSON\(\)\s*$/i.exec(block.cmd);
        const base = expr ? expr[1] : '{}.%FromJSON(json)';
        const json = vtFromJson(JSON.parse(block.lines.join('')), base);
        showViewerEntry({ server, global: expr ? expr[1] : block.cmd, value, time, kind: 'zw', tree: { t: 'node', k: [[expr ? expr[1] : 'json', json]] } });
        return;
    }
    const tree = vtFromZw(block.lines, zwExpression(block.cmd));
    const names = vtTopNames(tree);
    const title = names.length === 1 ? names[0] : block.cmd;
    showViewerEntry({ server, global: title, value, time, kind: 'zw', tree, selectPath: lineIndex >= 0 ? selectPathFor(block, lineIndex) : undefined });
}

/** Opens text as a read-only JSON document next to the viewer (Data Inspector > Open as JSON). */
async function openJsonDocument(title: string, text: string) {
    const id = String(++jsonDocSeq);
    jsonDocs.set(id, text);
    while (jsonDocs.size > 20) jsonDocs.delete(jsonDocs.keys().next().value as string);
    const name = (title || 'value').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 80) || 'value';
    const uri = vscode.Uri.from({ scheme: 'iris-json', path: '/' + name + '.json', query: id });
    const doc = await vscode.workspace.openTextDocument(uri);
    if (doc.languageId !== 'json') await vscode.languages.setTextDocumentLanguage(doc, 'json');
    await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preview: true });
}

function showViewerEntry(add: ViewerAdd) {
    if (!viewerPanel && viewerOpensFloating()) {
        queuedViewerAdds.push(add);
        if (!creatingViewer) creatingViewer = createFloatingViewerPanel().finally(() => { creatingViewer = undefined; });
        return;
    }
    if (!viewerPanel) {
        viewerPanel = createViewerPanel();
    }

    // If the panel's webview script hasn't announced itself as 'ready' yet (it just got (re)created
    // and is still loading), sending 'addEntry' now would race the listener registration and the
    // message would simply be dropped — queue it instead; the 'ready' handler flushes the queue.
    if (viewerPanelReady) {
        viewerPanel.webview.postMessage({ command: 'addEntry', ...add });
    } else {
        queuedViewerAdds.push(add);
    }
    // Wherever it is now (a column you moved it to, or its floating window), it stays there.
    viewerPanel.reveal(undefined, true);
}

/** Setting "floating": an empty floating window first, and the panel created right in it - so it never shows in
 *  column 2 first, and is never moved (moving reloads the page). Focus then goes back to the terminal. */
async function createFloatingViewerPanel() {
    const terminal = vscode.window.activeTerminal;
    let column = vscode.ViewColumn.Two;
    try {
        await vscode.commands.executeCommand('workbench.action.newEmptyEditorWindow');
        column = vscode.ViewColumn.Active;              // the new window's editor area is the active one now
    } catch {
        // no floating windows (very old VS Code): next to the editor as usual
    }
    const waiting = queuedViewerAdds;                   // createViewerPanel starts a fresh queue: keep what came in
    viewerPanel = createViewerPanel(column);
    queuedViewerAdds = waiting.concat(queuedViewerAdds);
    pendingKeepEditorTerminal = terminal;               // the 'ready' handler pins the tab, then focuses the terminal
}

function viewerOpensFloating(): boolean {
    return vscode.workspace.getConfiguration('iris-terminal').get<string>('dataInspector.openIn', 'beside') === 'floating';
}

function getWebviewContent(cspSource: string) {
    // Random per-load nonce so only this exact inline script may run (CSP script-src). The page itself
    // lives in media/globalViewer.html (embedded at build time into ./globalViewerHtml).
    const nonce = require('crypto').randomBytes(16).toString('hex');
    return GLOBAL_VIEWER_HTML.split('{{NONCE}}').join(nonce).split('{{CSP}}').join(cspSource);
}

function getTerminalTitle(serverDisplayName: string, ns: string) {
    return `IRIS: ${serverDisplayName}${ns ? ' - ' + ns : ''}`;
}

export function getSslMode(): SslMode {
    const mode = vscode.workspace.getConfiguration('iris-terminal').get<string>('sslMode', 'prefer');
    return (mode === 'require' || mode === 'off') ? mode : 'prefer';
}

export function getRejectUnauthorized(): boolean {
    return vscode.workspace.getConfiguration('iris-terminal').get<boolean>('tls.rejectUnauthorized', false);
}

export function getTelnetPort(): number {
    return vscode.workspace.getConfiguration('iris-terminal').get<number>('port', 23);
}

export const encodeInput = (data: string, encoding: string): Buffer => {
    if (encoding !== 'windows1255') return Buffer.from(data, 'utf8');
    const bytes: number[] = [];
    for (let i = 0; i < data.length; i++) {
        const charCode = data.charCodeAt(i);
        if (charCode >= 0x05D0 && charCode <= 0x05EA) bytes.push(charCode - 0x05D0 + 0xE0);
        else if (charCode < 256) bytes.push(charCode);
        else bytes.push(0x3F);
    }
    return Buffer.from(bytes);
};

const ENCODING_MEMORY_KEY = 'iris-terminal.encoding:';

/** Opens a terminal on a configured server: password (settings, Secret Storage or asked once), encoding and host.
 *  `interactive` (the "open terminal" command) always asks for the encoding and confirms the host; an automatic open
 *  (from "Run in Terminal" when no terminal is open) reuses the last encoding picked for that server and the configured host. */
async function startTerminal(context: vscode.ExtensionContext, chosenId: string, serverLabel: string,
    detectedNamespace: string, interactive: boolean): Promise<IrisSession | undefined> {
    const config = vscode.workspace.getConfiguration();
    const serverList: any = config.get('intersystems.servers') || config.get('interSystems.servers') || {};
    const entry = serverList[chosenId];
    const host = entry?.webServer?.host || entry?.host || '';
    const user = entry?.username || '';
    let pass = entry?.password || '';
    let passSource: IrisSession['passSource'] = pass ? 'settings' : 'none';

    // --- Secure password handling ---
    // Prefer a password already in settings.json for backward compatibility, but never
    // require plaintext storage: if none is configured, check SecretStorage, and if that's
    // empty too, prompt once and offer to remember it securely.
    if (!pass && user) {
        const secretKey = getSecretKey(chosenId, user);
        pass = (await context.secrets.get(secretKey)) || '';
        if (pass) {
            passSource = 'secret';
        } else {
            const entered = await vscode.window.showInputBox({
                prompt: `Password for ${user}@${chosenId} (leave blank to skip auto-login)`,
                password: true,
                ignoreFocusOut: true
            });
            if (entered) {
                pass = entered;
                passSource = 'manual';
                const remember = await vscode.window.showQuickPick(['Yes', 'No'], {
                    placeHolder: 'Remember this password securely (VS Code Secret Storage)?'
                });
                if (remember === 'Yes') {
                    await context.secrets.store(secretKey, entered);
                    passSource = 'secret';
                }
            }
        }
    } else if (pass) {
        vscode.window.showWarningMessage(
            `IRIS Terminal: the password for "${chosenId}" is stored in plain text in settings.json. ` +
            `Remove it from settings.json and reconnect to store it securely instead.`,
            'Got it'
        );
    }

    const remembered = context.globalState.get<string>(ENCODING_MEMORY_KEY + chosenId)
        || context.globalState.get<string>('iris-terminal.globalWatchEncoding:' + chosenId);
    let chosenEncoding: string | undefined;
    let encodingLabel = remembered === 'windows1255' ? 'Hebrew (Windows-1255)' : 'UTF-8';
    if (!interactive && (remembered === 'utf8' || remembered === 'windows1255')) {
        chosenEncoding = remembered;
    } else {
        const encodingSelection = await vscode.window.showQuickPick([
            { label: "Hebrew (Windows-1255)", description: "Cache servers", detail: "windows1255" },
            { label: "UTF-8", description: "IRIS servers", detail: "utf8" }
        ], { placeHolder: `Select Encoding for ${chosenId}` });
        if (!encodingSelection) return undefined;
        chosenEncoding = encodingSelection.detail;
        encodingLabel = encodingSelection.label;
    }
    await context.globalState.update(ENCODING_MEMORY_KEY + chosenId, chosenEncoding);

    let finalHost: string | undefined = host;
    if (interactive || !host) {
        finalHost = await vscode.window.showInputBox({
            prompt: `Connect to ${chosenId} (${encodingLabel})`,
            value: host,
            ignoreFocusOut: true
        });
    }
    if (!finalHost) return undefined;

    return openTerminal(context, {
        host: finalHost,
        user,
        pass,
        passSource,
        serverId: chosenId,
        serverDisplayName: serverLabel,
        initialNamespace: detectedNamespace,
        encoding: chosenEncoding || 'utf8'
    });
}

function openTerminal(context: vscode.ExtensionContext, opts: {
    host: string; user: string; pass: string; passSource: IrisSession['passSource']; serverId: string;
    serverDisplayName: string; initialNamespace: string; encoding: string;
}): IrisSession {
    const writeEmitter = new vscode.EventEmitter<string>();
    const nameEmitter = new vscode.EventEmitter<string>();
    const closeEmitter = new vscode.EventEmitter<number | void>();

    const session: IrisSession = {
        writeEmitter,
        nameEmitter,
        closeEmitter,
        decoder: new TextDecoder(opts.encoding === 'windows1255' ? 'windows-1255' : 'utf-8'),
        host: opts.host,
        user: opts.user,
        pass: opts.pass,
        serverId: opts.serverId,
        serverDisplayName: opts.serverDisplayName,
        initialNamespace: opts.initialNamespace,
        encoding: opts.encoding,
        lastKnownNS: opts.initialNamespace.toUpperCase(),
        targetNamespace: opts.initialNamespace.toUpperCase(),
        userSent: false,
        passSent: false,
        nsSent: false,
        ready: false,
        isConnected: false,
        isAlive: false,
        context,
        passSource: opts.passSource,
        reauthPromptShown: false,
        output: new OutputBlocks(),
        longLines: new LongLines()
    };

    const pty: vscode.Pseudoterminal = {
        onDidWrite: writeEmitter.event,
        onDidChangeName: nameEmitter.event,
        onDidClose: closeEmitter.event,
        open: (dims?: vscode.TerminalDimensions) => { if (dims) session.longLines.cols = dims.columns; connectSession(session); },
        // The width is needed to cut long lines exactly where the terminal wraps them (see LongLines).
        setDimensions: (dims: vscode.TerminalDimensions) => { session.longLines.cols = dims.columns; },
        close: () => {
            if (session.client) {
                session.client.removeAllListeners();
                session.client.destroy();
            }
        },
        handleInput: (data) => {
            if (!session.isAlive) {
                // Session is down: any keypress offers to reconnect.
                if (data === 'r' || data === 'R' || data === '\r') {
                    reconnectSession(session);
                }
                return;
            }
            if (!session.client) return;
            if (data === '\x1b[H' || data === '\x1b[1~') {
                session.client.write('\x1b[1~');
                return;
            }
            if (data === '\x1b[F' || data === '\x1b[4~') {
                session.client.write('\x1b[4~');
                return;
            }
            session.client.write(encodeInput(data, session.encoding));
        }
    };

    const initialTitle = getTerminalTitle(opts.serverDisplayName, opts.initialNamespace);
    const terminal = vscode.window.createTerminal({ name: initialTitle, pty });
    session.terminal = terminal;
    sessions.set(terminal, session);
    terminal.show();
    return session;
}

function connectSession(session: IrisSession) {
    const sslMode = getSslMode();
    session.userSent = false;
    session.passSent = false;
    session.nsSent = false;
    session.ready = false;
    session.isConnected = false;
    session.reauthPromptShown = false;
    session.output.reset();
    session.longLines.reset();
    // Freeze the namespace to `zn` into for this connect attempt now, before any data arrives.
    // lastKnownNS is also live-updated below as prompts stream in (for the tab title), and that
    // update can happen before this attempt gets to send its own `zn` — using a separate,
    // frozen field stops the live tracker from overwriting the target out from under it.
    session.targetNamespace = session.lastKnownNS;

    const connect = (trySSL: boolean) => {
        const port = getTelnetPort();
        const client: net.Socket | tls.TLSSocket = trySSL
            ? tls.connect({ host: session.host, port, rejectUnauthorized: getRejectUnauthorized(), timeout: 4000 })
            : net.createConnection(port, session.host);

        session.client = client;
        session.isAlive = true;

        // When we abandon this socket (SSL handshake failed, falling back to plaintext),
        // its 'close'/'error'/'data' events can still fire later, asynchronously, once the
        // real (fallback) connection is already up and working. Every handler below must
        // check isCurrent() before touching session state, otherwise a delayed event from a
        // dead socket falsely marks a perfectly healthy session as disconnected.
        const isCurrent = () => session.client === client;
        const abandon = () => {
            client.removeAllListeners();
            client.destroy();
        };

        // A TLS timeout only emits 'timeout', it does not error or close the socket on its own.
        client.on('timeout', () => {
            if (!isCurrent()) return;
            if (trySSL && !session.isConnected && sslMode !== 'require') {
                abandon();
                connect(false);
            } else if (!session.isConnected) {
                abandon();
                session.isAlive = false;
                session.writeEmitter.fire('\r\n\x1b[31m[Connection timed out]\x1b[0m\r\n');
                session.writeEmitter.fire('\x1b[33m[Disconnected — press Enter or R to reconnect]\x1b[0m\r\n');
            }
        });

        client.on('data', (data: Buffer) => {
            if (!isCurrent()) return;
            if (!session.isConnected) {
                if (trySSL) {
                    session.writeEmitter.fire('\x1b[32m[Encrypted SSL Connection]\x1b[0m\r\n');
                } else if (sslMode === 'prefer') {
                    session.writeEmitter.fire('\x1b[33m[UNENCRYPTED Telnet connection — SSL was not available]\x1b[0m\r\n');
                }
            }
            session.isConnected = true;
            session.lastDataAt = Date.now();

            // { stream: true } keeps partial multi-byte sequences that land on a chunk
            // boundary (common with Hebrew/UTF-8) until the rest of the bytes arrive.
            const str = session.decoder.decode(data, { stream: true });
            const shown = longLineLinksEnabled() ? session.longLines.annotate(str) : str;
            session.writeEmitter.fire(shown.replace(/\n/g, '\r\n'));
            const closed = session.output.feed(str);
            if (closed && session.pendingInspect) finishInspect(session, closed);

            // Match a namespace prompt at the END of the chunk only, so we don't pick up
            // unrelated "WORD>" text elsewhere in the output. Namespace names may contain
            // letters, digits, '%', '-' and '_', and may be followed by a stack-level suffix
            // such as "USER 2d0>".
            const promptMatch = str.match(/(?:^|\r|\n)([A-Z0-9%_-]+)(?:\s+\S+)?>\s*$/i);
            if (promptMatch && promptMatch[1] && session.terminal) {
                const currentNS = promptMatch[1].toUpperCase();
                if (currentNS !== session.lastKnownNS) {
                    session.lastKnownNS = currentNS;
                    session.nameEmitter.fire(getTerminalTitle(session.serverDisplayName, currentNS));
                }
            }

            // Username / password are only typed while logging in. Once the session is at a prompt, a program that
            // prints "Password:" must never get the stored password typed into it (nor be taken for a failed login).
            const lowerStr = session.ready ? '' : str.toLowerCase();
            if (session.user && !session.userSent && (lowerStr.includes('login:') || lowerStr.includes('username:'))) {
                session.userSent = true;
                client.write(session.user + '\r\n');
            }
            if (lowerStr.includes('password:')) {
                if (session.pass && !session.passSent) {
                    session.passSent = true;
                    client.write(session.pass + '\r\n');
                } else if (session.passSent && !session.reauthPromptShown) {
                    // The server is asking for the password again after we already sent one:
                    // that means the previous attempt was rejected. Don't resend the same
                    // (likely wrong) password automatically — repeated wrong attempts can trip
                    // an account lockout policy. Ask the user instead.
                    session.reauthPromptShown = true;
                    handleFailedLogin(session);
                }
            }
            // Target the namespace the session was last known to be in — for a first connect
            // that's simply the requested initial namespace; for a reconnect it's wherever the
            // user had actually navigated to before the disconnect. Uses the frozen
            // targetNamespace, not the live-updating lastKnownNS, which may already have been
            // bumped to the server's default namespace (e.g. "USER") by the prompt right after
            // login, before this check runs.
            //
            // Trigger on an actual detected namespace prompt (promptMatch, computed above),
            // not on session.passSent — some servers never show a literal "password:" text we
            // can react to (pre-authenticated sessions, certificate-based auth, a differently
            // worded login flow), which left passSent permanently false and this zn command
            // never sent at all, even though login had clearly already succeeded.
            // Ready once a prompt shows and, when a namespace has to be entered first, once the prompt after that `zn` shows.
            if (promptMatch && (session.nsSent || !session.targetNamespace)) session.ready = true;
            if (promptMatch && session.targetNamespace && !session.nsSent) {
                session.nsSent = true;
                client.write('zn "' + session.targetNamespace + '"\r\n');
            }
        });

        client.on('error', (err: any) => {
            if (!isCurrent()) return;
            if (trySSL && !session.isConnected && sslMode !== 'require') {
                abandon();
                connect(false);
                return;
            }
            session.isAlive = false;
            session.writeEmitter.fire('\r\n\x1b[31mConnection Error: ' + err.message + '\x1b[0m\r\n');
            session.writeEmitter.fire('\x1b[33m[Disconnected — press Enter or R to reconnect]\x1b[0m\r\n');
        });

        client.on('close', () => {
            if (!isCurrent()) return;
            if (session.isAlive) {
                session.isAlive = false;
                session.writeEmitter.fire('\r\n\x1b[33m[Session disconnected — press Enter or R to reconnect]\x1b[0m\r\n');
            }
        });
    };

    if (sslMode === 'off') {
        connect(false);
    } else {
        connect(true);
    }
}

/** Closes the connection now (the terminal tab stays; Enter or R reconnects). */
function disconnectSession(session: IrisSession) {
    const wasAlive = session.isAlive;
    if (session.client) {
        session.client.removeAllListeners();
        session.client.destroy();
    }
    session.client = undefined;
    session.isAlive = false;
    session.ready = false;
    session.pendingInspect = undefined;
    if (wasAlive) session.writeEmitter.fire('\r\n\x1b[33m[Disconnected — press Enter or R to reconnect]\x1b[0m\r\n');
}

/** force: also when the connection still counts as alive (a hung connection that has not timed out). */
function reconnectSession(session: IrisSession, force = false) {
    if (session.isAlive && !force) return; // already connected
    if (session.client) {
        session.client.removeAllListeners();
        session.client.destroy();
    }
    session.client = undefined;
    session.isAlive = false;
    session.writeEmitter.fire('\r\n\x1b[36m[Reconnecting...]\x1b[0m\r\n');
    connectSession(session);
}

// Called when the server prompts for a password a second time, which we treat as the
// previous attempt having been rejected. If the password we sent came from Secret Storage,
// it's now known to be stale, so it's cleared rather than left to fail silently again on
// every future connect. The user is asked for the correct one and can choose to save it.
async function handleFailedLogin(session: IrisSession) {
    session.writeEmitter.fire('\r\n\x1b[31m[Login failed — not retrying automatically to avoid an account lockout]\x1b[0m\r\n');

    if (session.passSource === 'secret') {
        await session.context.secrets.delete(getSecretKey(session.serverId, session.user));
    }

    const entered = await vscode.window.showInputBox({
        prompt: `Login to ${session.user}@${session.serverId} failed. Enter the correct password (leave blank to cancel):`,
        password: true,
        ignoreFocusOut: true
    });

    if (!entered) {
        session.writeEmitter.fire('\x1b[33m[No password entered — type it directly in the terminal, or use "IRIS: Reconnect Terminal" to try again]\x1b[0m\r\n');
        return;
    }

    session.pass = entered;
    session.passSource = 'manual';
    if (session.client && session.isAlive) {
        session.client.write(entered + '\r\n');
    }

    const remember = await vscode.window.showQuickPick(['Yes', 'No'], {
        placeHolder: 'Remember this password securely (VS Code Secret Storage)?'
    });
    if (remember === 'Yes') {
        await session.context.secrets.store(getSecretKey(session.serverId, session.user), entered);
        session.passSource = 'secret';
    }
}
// npm run compile - to compile the extension
// vsce package --skip-license

/** For the tests (scripts/fillin-selftest.js): the Fill-in tab's provider, Ctrl+Alt+R's pipeline and the context. */
export const _fillInForTests = {
    FillInViewProvider,
    sendCodeToIris,
    setContext: (c: vscode.ExtensionContext) => { extContext = c; }
};
