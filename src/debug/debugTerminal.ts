// The "IRIS Debug" terminal: the debugger's output window, like Studio's. What the program writes shows here as it
// runs; when it pauses, the place it paused at is shown and a prompt takes ObjectScript commands (the same ones the
// Debug Console takes: set, w, zw, other commands through $XECUTE). One terminal, reused by every debug session.
//
// It only listens to the messages between VS Code and the debug adapter (a "tracker"), so the adapter knows nothing
// about it.

import * as vscode from 'vscode';

const SETTING = 'iris-terminal.debug.outputTerminal';
const NAME = 'IRIS Debug';
const DIM = '\x1b[2m', YELLOW = '\x1b[33m', RED = '\x1b[31m', GREEN = '\x1b[32m', CYAN = '\x1b[36m', RESET = '\x1b[0m';

const crlf = (s: string) => s.replace(/\r?\n/g, '\r\n');

class DebugOutput {
    private readonly writeEmitter = new vscode.EventEmitter<string>();
    private readonly closeEmitter = new vscode.EventEmitter<void>();
    readonly terminal: vscode.Terminal;
    private session?: vscode.DebugSession;
    private namespace = '';
    private paused = false;
    private busy = false;              // a command is running
    private promptShown = false;
    private input = '';
    private history: string[] = [];
    private historyAt = -1;
    private atLineStart = true;        // the last thing written ended a line
    private runningNoteShown = false;
    private opened = false;
    private early: string[] = [];      // written before VS Code opened the terminal (it ignores those writes)
    private esc: string | undefined;   // a key's escape sequence, while its characters arrive
    closed = false;

    constructor() {
        const pty: vscode.Pseudoterminal = {
            onDidWrite: this.writeEmitter.event,
            onDidClose: this.closeEmitter.event,
            open: () => {
                this.opened = true;
                this.writeEmitter.fire(`${DIM}The output of IRIS debug sessions shows here. When the program pauses, type ObjectScript commands at the prompt.${RESET}\r\n`);
                for (const s of this.early.splice(0)) this.writeEmitter.fire(s);
            },
            close: () => { this.closed = true; },
            handleInput: data => this.onInput(data)
        };
        this.terminal = vscode.window.createTerminal({ name: NAME, pty, iconPath: new vscode.ThemeIcon('debug') });
    }

    private raw(s: string) { if (this.opened) this.writeEmitter.fire(s); else this.early.push(s); }

    private write(s: string) {
        if (!s) return;
        this.raw(s);
        this.atLineStart = /\n(\x1b\[[0-9;]*m)*$/.test(s);       // a colour code after the line break still counts
    }

    // ---- the prompt (only while paused) ----
    private promptText() { return `${CYAN}${this.namespace || 'IRIS'} (paused)>${RESET} `; }
    private showPrompt() {
        if (!this.paused || this.busy || this.promptShown) return;
        if (!this.atLineStart) this.write('\r\n');
        this.write(this.promptText() + this.input);
        this.promptShown = true;
    }
    private hidePrompt() {
        if (!this.promptShown) return;
        this.raw('\r\x1b[2K');                        // clear the prompt line
        this.promptShown = false;
        this.atLineStart = true;
    }
    /** Writes text above the prompt (the prompt and what is typed come back after it). */
    private print(s: string) {
        const again = this.promptShown;
        this.hidePrompt();
        this.write(crlf(s));
        if (again) this.showPrompt();
    }

    // ---- what the debug session says ----
    startSession(session: vscode.DebugSession) {
        this.session = session;
        this.paused = false;
        this.busy = false;
        this.input = '';
        this.runningNoteShown = false;
        // the namespace is known from the sign-in (noteDebugNamespace, just before) or the launch configuration
        this.namespace = String(session.configuration?.namespace || nextNamespace || '').toUpperCase();
        this.print(`\r\n${GREEN}──── ${session.name} ────${RESET}\r\n`);
    }

    setNamespace(ns: string) { if (ns) this.namespace = ns.toUpperCase(); }

    output(text: string, category: string | undefined) {
        if (!text) return;
        if (category === 'stderr') this.print(`${RED}${text}${RESET}`);
        else if (category === 'console' || category === 'important') this.print(`${DIM}${text}${RESET}`);
        else if (category === 'telemetry') return;
        else this.print(text);
    }

    async stopped(session: vscode.DebugSession, body: any) {
        if (session !== this.session) return;
        let where = '';
        try {
            const st = await session.customRequest('stackTrace', { threadId: body?.threadId ?? 1, startFrame: 0, levels: 1 });
            const f = st?.stackFrames?.[0];
            if (f) where = f.name || (f.source?.name ? `${f.source.name}:${f.line}` : '');
        } catch { /* where stays empty */ }
        const why = body?.reason === 'exception' ? 'stopped on an error' : body?.reason === 'breakpoint' ? 'paused at a breakpoint' :
            body?.reason === 'step' ? 'paused' : `paused (${body?.reason ?? ''})`;
        const err = body?.reason === 'exception' && body?.text ? `${RED}${body.text}${RESET}\r\n` : '';
        this.paused = true;
        this.print(`${err}${YELLOW}■ ${why}${where ? ' at ' + where : ''}${RESET}\r\n`);
        this.showPrompt();
    }

    continued() {
        this.paused = false;
        this.hidePrompt();
    }

    ended(session: vscode.DebugSession) {
        if (session !== this.session) return;
        this.paused = false;
        this.hidePrompt();
        this.print(`${GREEN}──── ended ────${RESET}\r\n`);
        this.session = undefined;
    }

    // ---- typing ----
    private onInput(data: string) {
        if (!this.paused || this.busy) {
            if (!this.runningNoteShown && /[^\x1b]/.test(data)) {
                this.runningNoteShown = true;
                this.print(`${DIM}(${this.session ? 'the program is running' : 'no debug session'}: commands can be typed here when it is paused)${RESET}\r\n`);
            }
            return;
        }
        // one character at a time; a key's escape sequence (arrows) may arrive whole or in pieces
        let typed = '';
        const flush = () => { if (typed) { this.input += typed; this.raw(typed); typed = ''; } };
        for (const ch of data) {
            if (this.esc !== undefined) {
                this.esc += ch;
                if ((this.esc.length > 1 && /^\[[0-9;]*[A-Za-z~]$/.test(this.esc)) || (this.esc.length === 1 && ch !== '[')) { const seq = this.esc; this.esc = undefined; this.key(seq); }
                continue;
            }
            if (ch === '\x1b') { flush(); this.esc = ''; continue; }
            if (ch === '\r') { flush(); void this.submit(); return; }
            if (ch === '\n') continue;
            if (ch === '\x7f' || ch === '\b') {                               // Backspace
                flush();
                if (this.input) { this.input = this.input.slice(0, -1); this.raw('\b \b'); }
                continue;
            }
            if (ch === '\x03') {                                                // Ctrl+C: drop the line (it stays visible)
                flush(); this.input = ''; this.historyAt = -1;
                this.write('^C\r\n'); this.promptShown = false; this.showPrompt();
                continue;
            }
            if (ch < ' ') continue;                                             // other control keys
            typed += ch;
        }
        flush();
    }

    /** Up / Down: earlier commands. Other keys with escape sequences (left / right ...) are ignored. */
    private key(seq: string) {
        if (seq !== '[A' && seq !== '[B') return;
        if (!this.history.length) return;
        if (seq === '[A') this.historyAt = this.historyAt < 0 ? this.history.length - 1 : Math.max(0, this.historyAt - 1);
        else this.historyAt = this.historyAt < 0 ? -1 : this.historyAt + 1;
        this.input = this.historyAt >= 0 && this.historyAt < this.history.length ? this.history[this.historyAt] : '';
        if (this.historyAt >= this.history.length) this.historyAt = -1;
        this.hidePrompt(); this.showPrompt();
    }

    private async submit() {
        const line = this.input.trim();
        this.input = '';
        this.historyAt = -1;
        this.write('\r\n');
        this.promptShown = false;
        if (!line) { this.showPrompt(); return; }
        if (this.history[this.history.length - 1] !== line) this.history.push(line);
        const session = this.session;
        if (!session) { this.print(`${DIM}(no debug session)${RESET}\r\n`); return; }
        this.busy = true;
        try {
            const r = await session.customRequest('evaluate', { expression: line, context: 'repl' });
            const result = r?.result ?? '';
            if (result !== '') this.write(crlf(String(result)) + (String(result).endsWith('\n') ? '' : '\r\n'));
        } catch (e: any) {
            // like Studio's output window: "w grid - Error <UNDEFINED>"
            const msg = String(e?.message || e);
            this.write(`${RED}${crlf(/^</.test(msg) ? `${line} - Error ${msg}` : msg)}${RESET}\r\n`);
        } finally {
            this.busy = false;
            this.showPrompt();
        }
    }

    dispose() { this.writeEmitter.dispose(); this.closeEmitter.dispose(); }
}

let out: DebugOutput | undefined;

function outputFor(show: boolean): DebugOutput {
    if (!out || out.closed) { out?.dispose(); out = new DebugOutput(); }
    if (show) out.terminal.show(true);
    return out;
}

export function registerDebugTerminal(debugType: string): vscode.Disposable[] {
    const enabled = () => vscode.workspace.getConfiguration().get<boolean>(SETTING, true);
    const factory: vscode.DebugAdapterTrackerFactory = {
        createDebugAdapterTracker(session) {
            if (!enabled()) return undefined;
            let o: DebugOutput | undefined;
            const term = () => (o && !o.closed ? o : (o = outputFor(false)));
            return {
                onWillStartSession: () => { o = outputFor(true); o.startSession(session); },
                onDidSendMessage: (m: any) => {
                    if (m?.type !== 'event') return;
                    switch (m.event) {
                        case 'output': term().output(m.body?.output ?? '', m.body?.category); break;
                        case 'stopped': void term().stopped(session, m.body); break;
                        case 'continued': term().continued(); break;
                        case 'terminated': case 'exited': term().ended(session); break;
                    }
                },
                onWillStopSession: () => term().ended(session),
                onError: (e: Error) => term().output(`The debug adapter failed: ${e.message}`, 'stderr')
            };
        }
    };
    return [
        vscode.debug.registerDebugAdapterTrackerFactory(debugType, factory),
        vscode.commands.registerCommand('iris-terminal.debug.showOutput', () => outputFor(true)),
        { dispose: () => { out?.terminal.dispose(); out?.dispose(); out = undefined; } }
    ];
}

let nextNamespace = '';
/** The namespace a session runs in (known once it is signed in, just before the session starts), for the prompt. */
export function noteDebugNamespace(namespace: string) { nextNamespace = namespace; out?.setNamespace(namespace); }
