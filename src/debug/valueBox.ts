// The box shown in the editor when the debugger stops on a variable that has no value: the error, a field for the
// value, and the buttons "Set and run line again", "Add to Watch", "Stop".
//
// Two ways to show it:
//   1. An inset in the editor, right under the line (a small page of our own, so it looks exactly as designed).
//      This uses VS Code's "editorInsets" API, which is still a proposed API: VS Code only lets an extension use it
//      when it is started with   "enable-proposed-api": ["<publisher>.<name>"]   in argv.json
//      (Preferences: Configure Runtime Arguments).
//      Proposed APIs only work in VS Code Insiders, so in the regular VS Code it is always way 2.
//   2. A VS Code comment box under the line, with the same parts in the same order: the title, the error, what to do,
//      a field for the value, Set and run line again / Add to Watch / Stop, and the Debug Console hint. VS Code draws
//      its frame and field (they cannot be restyled); the line is marked red and the variable underlined, as designed.

import * as vscode from 'vscode';

const COMMENT_CONTROLLER_ID = 'iris-terminal.debugFix';
const INSET_HINT_KEY = 'iris-terminal.debug.insetHintShown';
const INSET_LINES = 8;

export interface ValueBoxRequest {
    session: vscode.DebugSession;
    /** the variable that has no value: rate, arr(1,"x") */
    name: string;
    /** the error as the server wrote it: <UNDEFINED>SetGrid+2^WBLRSHOWFF *JOBSHOWFF */
    errorText: string;
    uri: vscode.Uri;
    /** 0-based line the program stopped on */
    line: number;
}

interface OpenBox { request: ValueBoxRequest; close(): void }

const open: OpenBox[] = [];
// the line the program stopped on (red) and the variable that has no value (wavy underline)
let lineMark: vscode.TextEditorDecorationType | undefined;
let nameMark: vscode.TextEditorDecorationType | undefined;
function marks() {
    lineMark ??= vscode.window.createTextEditorDecorationType({
        isWholeLine: true, backgroundColor: 'rgba(244, 71, 71, 0.16)',
        overviewRulerColor: new vscode.ThemeColor('editorError.foreground'), overviewRulerLane: vscode.OverviewRulerLane.Full
    });
    nameMark ??= vscode.window.createTextEditorDecorationType({
        textDecoration: 'underline wavy', color: new vscode.ThemeColor('editorError.foreground')
    });
    return { lineMark, nameMark };
}
const threads = new Map<vscode.CommentThread, ValueBoxRequest>();
let commentController: vscode.CommentController | undefined;
let extensionId = '';
let state: vscode.Memento | undefined;
let logLine: (text: string) => void = () => undefined;

export function closeValueBoxes(session?: vscode.DebugSession) {
    for (const box of [...open]) {
        if (session && box.request.session.id !== session.id) continue;
        open.splice(open.indexOf(box), 1);
        try { box.close(); } catch { /* already gone */ }
    }
}

function escapeHtml(s: string): string {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function nonce(): string {
    let s = '';
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    for (let i = 0; i < 32; i++) s += chars.charAt(Math.floor(Math.random() * chars.length));
    return s;
}

// ---- what the buttons do -------------------------------------------------------------------------------

/** Sets the variable; the text of the server's refusal when it did not work. */
async function setValue(request: ValueBoxRequest, value: string): Promise<string | undefined> {
    try {
        await request.session.customRequest('setExpression', { expression: request.name, value });
        return undefined;
    } catch (e: any) {
        return String(e?.message || e);
    }
}

async function runLineAgain(request: ValueBoxRequest) {
    // Continue through VS Code itself, so its toolbar and views follow.
    if (vscode.debug.activeDebugSession?.id === request.session.id) await vscode.commands.executeCommand('workbench.action.debug.continue');
    else vscode.window.showInformationMessage(`IRIS Debug: ${request.name} is set. Press Continue to go on.`);
}

/** Adds the variable to the Watch view, by selecting it on the line and running VS Code's own "Add to Watch". */
async function addToWatch(request: ValueBoxRequest) {
    try {
        const doc = await vscode.workspace.openTextDocument(request.uri);
        const text = doc.lineAt(Math.min(request.line, doc.lineCount - 1)).text;
        const base = request.name.replace(/\(.*$/, '');
        let at = text.indexOf(request.name);
        let length = request.name.length;
        if (at < 0) { at = text.search(new RegExp('(?<![%A-Za-z0-9])' + base.replace(/%/g, '\\%') + '(?![A-Za-z0-9])')); length = base.length; }
        if (at < 0) throw new Error('not on the line');
        const line = Math.min(request.line, doc.lineCount - 1);
        const selection = new vscode.Selection(line, at, line, at + length);
        const shown = vscode.window.visibleTextEditors.find(e => e.document.uri.toString() === request.uri.toString());
        const editor = await vscode.window.showTextDocument(doc, { viewColumn: shown?.viewColumn, selection, preserveFocus: false });
        await vscode.commands.executeCommand('editor.debug.action.selectionToWatch');
        editor.selection = new vscode.Selection(line, at, line, at);
    } catch {
        await vscode.env.clipboard.writeText(request.name);
        vscode.window.showInformationMessage(`IRIS Debug: ${request.name} is on the clipboard. In the Watch view press + and paste it.`);
    }
}

async function stopDebugging(request: ValueBoxRequest) {
    closeValueBoxes(request.session);
    await vscode.debug.stopDebugging(request.session);
}

// ---- 1. the inset in the editor ------------------------------------------------------------------------

export function insetHtml(request: ValueBoxRequest, cspSource: string, codeLine?: string): string {
    const n = nonce();
    const name = escapeHtml(request.name);
    // in the bottom panel the box is not under the line, so the line itself is shown at the top of it
    const where = codeLine === undefined ? '' :
        `<div class="code" title="${escapeHtml(codeLine)}"><span class="ln">${request.line + 1}</span>${escapeHtml(codeLine.trim())}</div>`;
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'nonce-${n}'; script-src 'nonce-${n}';">
<style nonce="${n}">
html, body { height: 100%; }
body { margin: 0; padding: 0; background: transparent; color: var(--vscode-editor-foreground); font-family: var(--vscode-font-family); font-size: var(--vscode-font-size, 13px); overflow: hidden; }
.box { box-sizing: border-box; margin: 4px 14px 4px 0; padding: 10px 14px; display: flex; flex-direction: column; gap: 8px;
  background: var(--vscode-inputValidation-errorBackground, var(--vscode-editorWidget-background)); border: 1px solid var(--vscode-inputValidation-errorBorder, var(--vscode-editorError-foreground)); }
.code { font-family: var(--vscode-editor-font-family, monospace); font-size: var(--vscode-editor-font-size, 13px); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; opacity: .9; }
.code .ln { color: var(--vscode-editorLineNumber-foreground); margin-right: 12px; }
.err { font-family: var(--vscode-editor-font-family, monospace); font-size: var(--vscode-editor-font-size, 13px); color: var(--vscode-errorForeground, var(--vscode-editorError-foreground)); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 0; }
label { font-family: var(--vscode-editor-font-family, monospace); white-space: nowrap; }
input { flex: 0 1 260px; min-width: 120px; height: 28px; box-sizing: border-box; padding: 0 8px; font-family: var(--vscode-editor-font-family, monospace); font-size: var(--vscode-editor-font-size, 13px);
  color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, var(--vscode-focusBorder)); border-radius: 2px; outline: none; }
input:focus { border-color: var(--vscode-focusBorder); }
button { height: 28px; padding: 0 12px; font: inherit; border-radius: 2px; cursor: pointer; white-space: nowrap;
  color: var(--vscode-button-secondaryForeground, var(--vscode-foreground)); background: var(--vscode-button-secondaryBackground, transparent); border: 1px solid var(--vscode-button-border, var(--vscode-contrastBorder, transparent)); }
button:hover { background: var(--vscode-button-secondaryHoverBackground); }
button.primary { color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
button.primary:hover { background: var(--vscode-button-hoverBackground); }
button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
button:disabled, input:disabled { opacity: 0.6; cursor: default; }
.hint { color: var(--vscode-descriptionForeground); font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.hint.bad { color: var(--vscode-errorForeground, var(--vscode-editorError-foreground)); }
code { font-family: var(--vscode-editor-font-family, monospace); }
</style>
</head>
<body>
<div class="box">
  ${where}
  <div class="err" title="${escapeHtml(request.errorText)}">${escapeHtml(request.errorText)}</div>
  <div>The variable <b>${name}</b> has no value on this line. Give it one and run the line again.</div>
  <form class="row" id="form">
    <label for="value">${name} =</label>
    <input id="value" autocomplete="off" spellcheck="false" placeholder='4.5  or  "text"' autofocus>
    <button class="primary" type="submit" id="set">Set and run line again</button>
    <button type="button" id="watch">Add to Watch</button>
    <button type="button" id="stop">Stop</button>
  </form>
  <div class="hint" id="hint">The same thing from the Debug Console: <code>set ${name}=4.5</code> then Continue. Esc closes this box; the program stays paused.</div>
</div>
<script nonce="${n}">
(function () {
  const vscode = acquireVsCodeApi();
  const value = document.getElementById('value');
  const hint = document.getElementById('hint');
  const hintText = hint.innerHTML;
  const controls = [value, document.getElementById('set'), document.getElementById('watch'), document.getElementById('stop')];
  function busy(on) { controls.forEach(function (c) { c.disabled = on; }); }
  document.getElementById('form').addEventListener('submit', function (e) {
    e.preventDefault();
    if (value.value.trim() === '') { hint.className = 'hint bad'; hint.textContent = 'Type a value first: a number, a "string" in quotes, or an expression.'; value.focus(); return; }
    busy(true);
    vscode.postMessage({ type: 'set', value: value.value });
  });
  document.getElementById('watch').addEventListener('click', function () { vscode.postMessage({ type: 'watch' }); });
  document.getElementById('stop').addEventListener('click', function () { busy(true); vscode.postMessage({ type: 'stop' }); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') vscode.postMessage({ type: 'close' }); });
  value.addEventListener('input', function () { if (hint.className !== 'hint') { hint.className = 'hint'; hint.innerHTML = hintText; } });
  window.addEventListener('message', function (e) {
    if (e.data && e.data.type === 'error') { busy(false); hint.className = 'hint bad'; hint.textContent = e.data.text; value.focus(); value.select(); }
  });
  value.focus();
})();
</script>
</body>
</html>`;
}

async function editorFor(uri: vscode.Uri, timeoutMs: number): Promise<vscode.TextEditor | undefined> {
    const wanted = uri.toString();
    const until = Date.now() + timeoutMs;
    for (;;) {
        const hit = vscode.window.visibleTextEditors.find(e => e.document.uri.toString() === wanted);
        if (hit || Date.now() > until) return hit;
        await new Promise(r => setTimeout(r, 100));
    }
}

/** 'shown', or why not: 'off' = VS Code does not let this extension use editor insets, 'failed' = anything else. */
async function showInset(request: ValueBoxRequest): Promise<'shown' | 'off' | 'failed'> {
    const create = (vscode.window as any).createWebviewTextEditorInset;
    if (typeof create !== 'function') return 'off';
    // VS Code opens the document at the stop a moment after the debugger reports it
    const editor = await editorFor(request.uri, 4000);
    if (!editor) return 'failed';
    let inset: any;
    try {
        inset = create.call(vscode.window, editor, request.line, INSET_LINES, { enableScripts: true });
    } catch (e: any) {
        logLine(`  editor insets are not available to this extension (${e?.message || e})`);
        return 'off';
    }
    try {
        const box: OpenBox = { request, close: () => inset.dispose() };
        open.push(box);
        inset.onDidDispose(() => { const i = open.indexOf(box); if (i >= 0) open.splice(i, 1); });
        inset.webview.onDidReceiveMessage(async (msg: any) => {
            if (msg?.type === 'set') {
                const problem = await setValue(request, String(msg.value ?? ''));
                if (problem) { inset.webview.postMessage({ type: 'error', text: problem }); return; }
                closeValueBoxes(request.session);
                await runLineAgain(request);
            } else if (msg?.type === 'watch') await addToWatch(request);
            else if (msg?.type === 'stop') await stopDebugging(request);
            else if (msg?.type === 'close') closeValueBoxes(request.session);
        });
        inset.webview.html = insetHtml(request, inset.webview.cspSource);
        return 'shown';
    } catch (e: any) {
        logLine(`  the value box could not be drawn in the editor (${e?.message || e})`);
        try { inset.dispose(); } catch { /* ignore */ }
        return 'failed';
    }
}

// ---- 2. the comment box --------------------------------------------------------------------------------

const mdCode = (s: string) => '`' + s.replace(/`/g, "'") + '`';

/** Marks the line red and underlines the variable in the editor showing it (until the box closes). */
async function markLine(request: ValueBoxRequest): Promise<() => void> {
    const editor = await editorFor(request.uri, 3000);
    if (!editor) return () => undefined;
    const { lineMark, nameMark } = marks();
    const line = Math.min(request.line, editor.document.lineCount - 1);
    const text = editor.document.lineAt(line).text;
    const base = request.name.replace(/\(.*$/, '');
    const names: vscode.Range[] = [];
    const re = new RegExp('(?<![%A-Za-z0-9.$^])' + base.replace(/[%$]/g, m => '\\' + m) + '(?![A-Za-z0-9])', 'g');
    for (const m of text.matchAll(re)) names.push(new vscode.Range(line, m.index!, line, m.index! + base.length));
    editor.setDecorations(lineMark, [new vscode.Range(line, 0, line, 0)]);
    editor.setDecorations(nameMark, names);
    return () => { try { editor.setDecorations(lineMark, []); editor.setDecorations(nameMark, []); } catch { /* editor closed */ } };
}

async function showCommentBox(request: ValueBoxRequest) {
    if (!commentController) commentController = vscode.comments.createCommentController(COMMENT_CONTROLLER_ID, 'IRIS Debug');
    commentController.options = {
        prompt: `${request.name} =`,
        placeHolder: `${request.name} =   4.5   or   "text"   or an expression          Ctrl+Enter: Set and run line again`
    };
    // the same parts as the designed box: the error, what to do, (the field and buttons), the Debug Console hint
    const body = new vscode.MarkdownString(
        `${mdCode(request.errorText)}\n\n` +
        `The variable **${request.name}** has no value on this line. Give it one and run the line again.\n\n` +
        `*The same thing from the Debug Console or the IRIS Debug terminal:* ${mdCode(`set ${request.name}=4.5`)} *then Continue.*`);
    const comment: vscode.Comment = { body, mode: vscode.CommentMode.Preview, author: { name: 'IRIS Debug' } };
    const thread = commentController.createCommentThread(request.uri, new vscode.Range(request.line, 0, request.line, 0), [comment]);
    thread.label = 'Stopped on an undefined variable';
    thread.canReply = true;
    thread.contextValue = 'irisDebugFix';
    thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
    threads.set(thread, request);
    let unmark: () => void = () => undefined;
    const box: OpenBox = { request, close: () => { threads.delete(thread); thread.dispose(); unmark(); } };
    open.push(box);
    unmark = await markLine(request);
    if (!open.includes(box)) unmark();                    // closed meanwhile
}

async function offerInsets() {
    // proposed APIs are only available in VS Code Insiders: in the regular VS Code the hint would only mislead
    if (!/insiders/i.test(vscode.env.appName)) return;
    if (!state || state.get<boolean>(INSET_HINT_KEY)) return;
    await state.update(INSET_HINT_KEY, true);
    const line = `"enable-proposed-api": ["${extensionId}"]`;
    const openArgv = 'Copy the line and open argv.json';
    const picked = await vscode.window.showInformationMessage(
        'IRIS Debug: the box for an undefined variable can be drawn inside the editor exactly as designed (one compact box with the field and its buttons), ' +
        `but VS Code only allows that when it is started with  ${line}  in argv.json. Add that line, restart VS Code, and the box changes by itself. ` +
        'Until then the value is typed in a comment box on the line.',
        openArgv, 'Not now');
    if (picked === openArgv) {
        await vscode.env.clipboard.writeText(line);
        await vscode.commands.executeCommand('workbench.action.configureRuntimeArguments');
    }
}

// ---- entry points --------------------------------------------------------------------------------------

// ---- 0. our own red box, in a bottom-panel tab ("IRIS Debug") --------------------------------------------

const VALUE_VIEW_ID = 'iris-terminal.debugValue';
const VALUE_WANTED_KEY = 'iris-terminal.debugValueWanted';

/** The tab: it is shown (context key) only while a value is wanted, and holds the box for that stop. */
class ValueView implements vscode.WebviewViewProvider {
    private view?: vscode.WebviewView;
    private request?: ValueBoxRequest;
    private codeLine = '';

    resolveWebviewView(view: vscode.WebviewView) {
        this.view = view;
        view.webview.options = { enableScripts: true };
        view.webview.onDidReceiveMessage(m => { void this.onMessage(m); });
        view.onDidDispose(() => { if (this.view === view) this.view = undefined; });
        this.render();
    }

    private render() {
        if (!this.view) return;
        this.view.webview.html = this.request
            ? insetHtml(this.request, this.view.webview.cspSource, this.codeLine)
            : `<!DOCTYPE html><html><body style="font-family: var(--vscode-font-family); color: var(--vscode-descriptionForeground); padding: 8px 14px">When a program being debugged stops on &lt;UNDEFINED&gt;, the variable's value is asked here.</body></html>`;
    }

    private async onMessage(msg: any) {
        const request = this.request;
        if (!request) return;
        if (msg?.type === 'set') {
            const problem = await setValue(request, String(msg.value ?? ''));
            if (problem) { void this.view?.webview.postMessage({ type: 'error', text: problem }); return; }
            closeValueBoxes(request.session);
            await runLineAgain(request);
        } else if (msg?.type === 'watch') await addToWatch(request);
        else if (msg?.type === 'stop') await stopDebugging(request);
        else if (msg?.type === 'close') closeValueBoxes(request.session);
    }

    async show(request: ValueBoxRequest, codeLine: string) {
        this.request = request;
        this.codeLine = codeLine;
        await vscode.commands.executeCommand('setContext', VALUE_WANTED_KEY, true);
        if (this.view) { this.render(); this.view.show(false); }
        else await vscode.commands.executeCommand(`${VALUE_VIEW_ID}.focus`);    // creates the view (render() then)
    }

    clear(request: ValueBoxRequest) {
        if (this.request !== request) return;
        this.request = undefined;
        this.render();
        void vscode.commands.executeCommand('setContext', VALUE_WANTED_KEY, false);
    }
}

let valueView: ValueView | undefined;

/**
 * The default: our own red box - the stopped line, the error, NAME = with a one-line field, Set and run line again,
 * Add to Watch, Stop - in a tab of the bottom panel that comes to the front with the field ready to type in (the
 * editor cannot hold a box of an extension's own in the regular VS Code). The line is marked red and the variable
 * underlined; VS Code's own red notice is left out (the box says the same).
 */
export async function showPanelBox(request: ValueBoxRequest): Promise<boolean> {
    if (!valueView) return false;
    closeValueBoxes(request.session);
    let codeLine = '';
    try { const doc = await vscode.workspace.openTextDocument(request.uri); codeLine = doc.lineAt(Math.min(request.line, doc.lineCount - 1)).text; } catch { /* the box works without it */ }
    let unmark: () => void = () => undefined;
    const view = valueView;
    const entry: OpenBox = { request, close: () => { view.clear(request); unmark(); } };
    open.push(entry);
    await view.show(request, codeLine);
    unmark = await markLine(request);
    if (!open.includes(entry)) unmark();
    return true;
}

/** Where the variable is on its line (the first time it is written there). */
function nameRange(text: string, line: number, name: string): vscode.Range | undefined {
    let at = text.indexOf(name), length = name.length;
    if (at < 0) {
        const base = name.replace(/\(.*$/, '');
        const m = new RegExp('(?<![%A-Za-z0-9.$^])' + base.replace(/[%$]/g, c => '\\' + c) + '(?![A-Za-z0-9])').exec(text);
        if (!m) return undefined;
        at = m.index; length = base.length;
    }
    return new vscode.Range(line, at, line, at + length);
}

/**
 * The default: VS Code's red error box stays under the line, and a small one-line field opens right on the variable,
 * in the code. It is VS Code's own inline field (the one F2 / Rename uses): a rename handler is put on this file only
 * while the program waits for the value, and what is typed is not a new name - Enter gives the variable that value
 * and runs the line again; nothing in the file changes. Esc closes it (the program stays paused); F2 on the variable
 * opens it again. False when it could not be opened (the caller then uses the field at the top).
 */
export async function showEditorField(request: ValueBoxRequest): Promise<boolean> {
    closeValueBoxes(request.session);
    const editor = await editorFor(request.uri, 4000);
    if (!editor) return false;
    const line = Math.min(request.line, editor.document.lineCount - 1);
    const range = nameRange(editor.document.lineAt(line).text, line, request.name);
    if (!range) return false;
    const target = request.uri.toString();
    let unmark: () => void = () => undefined;
    let status: vscode.Disposable | undefined;
    const provider: vscode.RenameProvider = {
        prepareRename(doc) {
            if (doc.uri.toString() !== target) throw new Error('Rename is paused while the debugger waits for a value.');
            return { range, placeholder: '' };
        },
        async provideRenameEdits(_doc, _pos, newName) {
            const value = newName.trim();
            if (!value) throw new Error(`Type a value for ${request.name}: a number, a "string" in quotes, or an expression.`);
            const problem = await setValue(request, value);
            if (problem) throw new Error(`${problem}  (F2 on ${request.name} to try again)`);
            closeValueBoxes(request.session);
            void runLineAgain(request);
            return new vscode.WorkspaceEdit();                    // nothing in the file changes
        }
    };
    const base = request.uri.path.replace(/^.*\//, '');
    const registration = vscode.languages.registerRenameProvider({ scheme: request.uri.scheme, pattern: `**/${base}` }, provider);
    const entry: OpenBox = { request, close: () => { registration.dispose(); status?.dispose(); unmark(); } };
    open.push(entry);
    status = vscode.window.setStatusBarMessage(`$(debug-alt) ${request.name} has no value: type it in the field on the line - Enter: set and run the line again, Esc: later (F2 on ${request.name} opens it again), Stop: Shift+F5`);
    unmark = await markLine(request);
    // VS Code moves focus to the line it stopped on; then the field opens on the variable
    await new Promise(r => setTimeout(r, 150));
    if (!open.includes(entry)) return true;
    const shown = await vscode.window.showTextDocument(editor.document, { viewColumn: editor.viewColumn, selection: new vscode.Selection(range.start, range.start), preserveFocus: false });
    shown.revealRange(range);
    await vscode.commands.executeCommand('editor.action.rename');
    return true;
}

/**
 * The field at the top of the window: VS Code's own red error box stays under the line (the stop is reported as an exception), and a one-line
 * field opens at the top of the window. Enter sets the value and runs the line again; its buttons are Add to Watch and
 * Stop. Esc closes it and leaves the program paused. The line is marked and the variable underlined until it goes on.
 */
export async function showTopValueBox(request: ValueBoxRequest): Promise<void> {
    closeValueBoxes(request.session);
    const WATCH = 'Add to Watch', STOP = 'Stop debugging';
    const box = vscode.window.createInputBox();
    box.title = `${request.name} has no value  -  Enter: set it and run the line again`;
    box.prompt = `${request.errorText}        Esc: later (the program stays paused; Set Value in Watch, or the IRIS Debug terminal)`;
    box.placeholder = `${request.name} =    4.5   or   "text"   or an expression`;
    box.ignoreFocusOut = true;
    box.buttons = [{ iconPath: new vscode.ThemeIcon('eye'), tooltip: WATCH }, { iconPath: new vscode.ThemeIcon('debug-stop'), tooltip: STOP }];
    let unmark: () => void = () => undefined;
    let gone = false;
    const entry: OpenBox = { request, close: () => { gone = true; try { box.hide(); } catch { /* disposed */ } unmark(); } };
    open.push(entry);
    box.onDidChangeValue(() => { box.validationMessage = undefined; });
    box.onDidAccept(async () => {
        const value = box.value.trim();
        if (!value) { box.validationMessage = 'Type a value first: a number, a "string" in quotes, or an expression.'; return; }
        box.busy = true; box.enabled = false;
        const problem = await setValue(request, value);
        box.busy = false; box.enabled = true;
        if (problem) { box.validationMessage = problem; return; }          // the field stays, with the server's answer
        closeValueBoxes(request.session);
        await runLineAgain(request);
    });
    box.onDidTriggerButton(async b => {
        if (b.tooltip === WATCH) { await addToWatch(request); if (!gone) box.show(); }
        else await stopDebugging(request);
    });
    // Esc: the field closes; the marks stay until the program goes on
    box.onDidHide(() => box.dispose());
    box.show();
    unmark = await markLine(request);
    if (gone) unmark();
}

/** Shows the box. False when neither way worked (the caller then asks at the top of the window). */
export async function showValueBox(request: ValueBoxRequest): Promise<boolean> {
    closeValueBoxes(request.session);
    const inset = await showInset(request);
    if (inset === 'shown') return true;
    try {
        await showCommentBox(request);
        if (inset === 'off') void offerInsets();
        return true;
    } catch (e: any) {
        logLine(`  the value box could not be shown in the editor (${e?.message || e})`);
        return false;
    }
}

export function registerValueBox(context: vscode.ExtensionContext, log: (text: string) => void): vscode.Disposable[] {
    valueView = new ValueView();
    extensionId = context.extension.id;
    state = context.globalState;
    logLine = log;
    const ofReply = (reply: vscode.CommentReply | undefined) => (reply ? threads.get(reply.thread) : undefined);
    return [
        vscode.window.registerWebviewViewProvider(VALUE_VIEW_ID, valueView, { webviewOptions: { retainContextWhenHidden: true } }),
        vscode.commands.registerCommand('iris-terminal.debug.fix.setAndContinue', async (reply: vscode.CommentReply) => {
            const request = ofReply(reply);
            if (!request) return;
            const value = (reply.text ?? '').trim();
            if (value === '') { vscode.window.showInformationMessage(`IRIS Debug: type a value for ${request.name} first.`); return; }
            const problem = await setValue(request, value);
            if (problem) { vscode.window.showErrorMessage(`IRIS Debug: could not set ${request.name}: ${problem}`); return; }   // the box stays
            closeValueBoxes(request.session);
            await runLineAgain(request);
        }),
        vscode.commands.registerCommand('iris-terminal.debug.fix.addToWatch', async (reply: vscode.CommentReply) => {
            const request = ofReply(reply);
            if (request) await addToWatch(request);
        }),
        vscode.commands.registerCommand('iris-terminal.debug.fix.stop', async (reply: vscode.CommentReply) => {
            const request = ofReply(reply);
            if (request) await stopDebugging(request);
        }),
        vscode.debug.onDidTerminateDebugSession(session => closeValueBoxes(session)),
        { dispose: () => { closeValueBoxes(); commentController?.dispose(); commentController = undefined; lineMark?.dispose(); nameMark?.dispose(); lineMark = nameMark = undefined; } }
    ];
}
