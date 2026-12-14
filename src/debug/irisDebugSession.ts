// The debug adapter of IRIS Terminal Bridge: it sits between VS Code's debug UI (toolbar, Variables, Watch, Call
// Stack, Breakpoints, Debug Console) and the server's debug WebSocket.
//
// The flow of a session (connect, launch, breakpoints, call stack, variables, stepping) follows the debug adapter of
// the InterSystems ObjectScript extension (intersystems-community/vscode-objectscript, MIT License - see
// THIRD_PARTY_NOTICES.md). What this one adds:
//   - a value can be given to a variable that has none yet: from Watch (Set Value), Variables, or the Debug Console
//   - the Debug Console takes ObjectScript commands (set, write, zwrite, kill, do ...) like Studio's output window
//   - a stop on an error is shown as one, with its text; <UNDEFINED> names the variable so it can be set
//   - every command and answer of the protocol can be written to a log
//
// No vscode import: everything that needs VS Code comes in through DebugHost, so the adapter can be run against a
// simulated server in a test.

import {
    DebugSession, InitializedEvent, InvalidatedEvent, OutputEvent, Scope, Source, StackFrame, StoppedEvent,
    TerminatedEvent, Thread, ThreadEvent
} from '@vscode/debugadapter';
import { DebugProtocol } from '@vscode/debugprotocol';
import WebSocket from 'ws';
import * as xdebug from './xdebugConnection';
import { findMethods, lineOfOffset, offsetOfLine } from './classMap';
import {
    errorIn, isLocalTarget, isPlainReference, isSettableExpression, parseConsoleLine, undefinedNameIn, WriteArg,
    xecuteExpression, zwValue
} from './consoleCommands';

export interface SessionTarget {
    /** address of the debug WebSocket */
    url: string;
    /** Cookie header of the signed-in web session ('' when the server set none) */
    cookie: string;
    /** Authorization header to send as well (some gateways do not pass the session cookie on) */
    authorization?: string;
    rejectUnauthorized: boolean;
    namespace: string;
    stepGranularity: 'command' | 'line';
    /** ms to wait for the server's first packet */
    connectTimeoutMs: number;
}

export interface DebugHost {
    /** one line for the IRIS Debug log */
    log(text: string): void;
    /** whether protocol commands and answers are logged too */
    traceOn(): boolean;
    /** The server document behind a source VS Code names (breakpoints): its name, namespace and text. */
    docForSource(sourcePath: string): Promise<{ docName?: string; namespace?: string; text?: string; problem?: string }>;
    /** Where a server document can be shown: a path / URI string for VS Code, and its text ('' when unreadable). */
    sourceForDoc(docName: string, namespace: string): Promise<{ path?: string; text: string }>;
    /** Whether the host shows this error at the line itself (then VS Code's own error notice is not asked for). */
    showsErrorItself(text: string): boolean;
    /** The program stopped on an error and is still there (paused). */
    stoppedOnError(text: string): void;
    /** The program ended and its last output was an error. */
    endedWithError(text: string): void;
    /** The program goes on (continue / step) or the session is over: what was shown for the last stop is stale. */
    resumed(): void;
}

interface LaunchArguments extends DebugProtocol.LaunchRequestArguments {
    /** what to run: ##class(Pkg.Cls).Method(args)  or  Label^Routine(args) */
    program: string;
}

interface AttachArguments extends DebugProtocol.AttachRequestArguments {
    processId?: string | number;
}

type SetMode = 'unknown' | 'expression' | 'literal';

const UNDEFINED_TEXT = '<UNDEFINED>';
const ZW_MAX_LINES = 5000;

function errorText(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
}

/** A value that is really the text of an error (the server answers an evaluation that failed this way). */
function errorValue(value: string | undefined): string | undefined {
    return value !== undefined && /^<[A-Z][A-Z ]+>/.test(value) ? value : undefined;
}

/** The place of a routine line (1-based) as the server writes it: the label above it, the lines after it, the routine. */
export function routinePlace(text: string, line1: number, routine: string): string | undefined {
    const lines = text.split(/\r?\n/);
    for (let i = Math.min(line1, lines.length) - 1; i >= 0; i--) {
        const m = /^([%A-Za-z][%A-Za-z0-9]*)(?=[\s(;/]|$)/.exec(lines[i]);
        if (!m || (i === 0 && m[1].toUpperCase() === 'ROUTINE')) continue;
        const offset = line1 - 1 - i;
        return `${m[1]}${offset ? '+' + offset : ''}^${routine}`;
    }
    return undefined;
}

export function formatPropertyValue(property: xdebug.BaseProperty): string {
    if (property.hasChildren || property.type === 'array' || property.type === 'object') {
        if (property.type === 'array') return 'array(' + (property.hasChildren ? property.numberOfChildren : 0) + ')';
        if (property.type === 'object' && property.class) return property.class;
        return property.type;
    }
    if (property.type === 'undefined') return UNDEFINED_TEXT;
    let display = property.value || property.type === 'string' ? property.value! : property.type;
    if (property.type === 'string') display = '"' + display + '"';
    else if (property.type === 'bool') display = !!parseInt(display, 10) + '';
    return display;
}

export class IrisDebugSession extends DebugSession {
    private _connection: xdebug.Connection | undefined;
    private _socket: WebSocket | undefined;
    private _namespace: string;

    private _debugTargetSet = false;
    private _debugTargetFailed = false;
    private _isLaunch = false;
    private _terminated = false;

    private _stackFrameIdCounter = 1;
    private _stackFrames = new Map<number, xdebug.StackFrame>();
    private _variableIdCounter = 1;
    private _contexts = new Map<number, xdebug.Context>();
    private _contextNames = ['Private', 'Public', 'Class'];
    private _properties = new Map<number, xdebug.Property>();
    private _evalResultProperties = new Map<number, xdebug.EvalResultProperty>();

    /** how the server takes the value of a property_set: as an expression it evaluates, or as the text itself */
    private _setMode: SetMode = 'unknown';
    private _xecuteNoteShown = false;
    /** pieces of program output received (zw waits for the real zwrite's output) */
    private _stdoutCount = 0;
    private _lastException: { name: string; message: string } | undefined;
    private _lastErrorOutput: string | undefined;
    private _stoppedOnError = false;

    public constructor(private readonly target: SessionTarget, private readonly host: DebugHost) {
        super();
        // Lines and columns go to VS Code as they are computed here (1-based), like the adapter this follows.
        this.setDebuggerLinesStartAt1(true);
        this.setDebuggerColumnsStartAt1(true);
        this._namespace = target.namespace;
    }

    // ---- small helpers ---------------------------------------------------------------------------------

    private get conn(): xdebug.Connection {
        if (!this._connection) throw new Error('The debug connection to the server is closed.');
        return this._connection;
    }

    private out(text: string, category: 'stdout' | 'stderr' | 'console' = 'console') {
        this.sendEvent(new OutputEvent(text.endsWith('\n') ? text : text + '\n', category));
    }

    private fail(response: DebugProtocol.Response, e: unknown, code = 1) {
        const message = errorText(e);
        this.host.log(`  ${response.command} failed: ${message}`);
        this.sendErrorResponse(response, { id: code, format: '{_msg}', variables: { _msg: message } });
    }

    /** Commands that read or change variables only work while the program is paused. */
    private requirePaused() {
        if (this.conn.isPendingExecuteCommand) {
            throw new Error('The program is running. Pause it or wait for a breakpoint first.');
        }
    }

    private levelOfFrame(frameId: number | undefined): number {
        if (frameId === undefined) return 0;
        return this._stackFrames.get(frameId)?.level ?? 0;
    }

    private terminate() {
        if (this._terminated) return;
        this._terminated = true;
        this.host.resumed();
        if (this._lastErrorOutput && !this._stoppedOnError) this.host.endedWithError(this._lastErrorOutput);
        this.sendEvent(new TerminatedEvent());
    }

    private closeConnection() {
        const c = this._connection;
        this._connection = undefined;
        if (c) {
            try { this.sendEvent(new ThreadEvent('exited', c.id)); } catch { /* the session is going away */ }
            c.close().catch(() => undefined);
        }
    }

    // ---- start -----------------------------------------------------------------------------------------

    protected async initializeRequest(response: DebugProtocol.InitializeResponse): Promise<void> {
        response.body = {
            ...response.body,
            supportsConfigurationDoneRequest: true,
            supportsEvaluateForHovers: true,
            supportsSetVariable: true,
            supportsSetExpression: true,
            supportsConditionalBreakpoints: true,
            supportsHitConditionalBreakpoints: true,
            supportsStepBack: false,
            supportsDataBreakpoints: true,
            supportsExceptionInfoRequest: true
        };
        try {
            this.host.log(`Connecting to ${this.target.url}`);
            const headers: Record<string, string> = {};
            if (this.target.cookie) headers.cookie = this.target.cookie;
            if (this.target.authorization) headers.authorization = this.target.authorization;
            const socket = new WebSocket(this.target.url, { rejectUnauthorized: this.target.rejectUnauthorized, headers });
            this._socket = socket;

            let socketProblem = '';
            socket.on('unexpected-response', (_req, res) => {
                socketProblem = `the server answered HTTP ${res.statusCode} instead of opening the debug WebSocket`;
                this.host.log(`  ${socketProblem}`);
                socket.terminate();
            });

            const connection = new xdebug.Connection(socket);
            this._connection = connection;
            connection.trace = (direction, text) => {
                if (!this.host.traceOn()) return;
                const t = text.length > 6000 ? text.slice(0, 6000) + ` ... (${text.length} characters)` : text;
                this.host.log(`${direction === 'send' ? '>>' : '<<'} ${t.trimEnd()}`);
            };
            const gone = (why: string) => {
                if (this._connection !== connection) return;
                this.host.log(`Debug connection closed${why ? ': ' + why : ''}`);
                this._connection = undefined;
                try { this.sendEvent(new ThreadEvent('exited', connection.id)); } catch { /* ignore */ }
                this.terminate();
            };
            connection
                .on('warning', (warning: string) => this.out(warning))
                .on('close', () => gone(socketProblem))
                .on('error', (error: Error) => { socketProblem = socketProblem || error.message; gone(socketProblem); })
                .on('stdout', (data: string) => {
                    this._stdoutCount++;
                    const err = errorIn(data);
                    if (err) this._lastErrorOutput = err; else if (data.trim() !== '') this._lastErrorOutput = undefined;
                    this.sendEvent(new OutputEvent(data, 'stdout'));
                });

            await Promise.race([
                connection.waitForInitPacket(),
                new Promise((_, reject) => setTimeout(
                    () => reject(new Error(socketProblem || `no answer from the debug WebSocket within ${Math.round(this.target.connectTimeoutMs / 1000)} s`)),
                    this.target.connectTimeoutMs))
            ]).catch(e => { throw new Error(socketProblem || errorText(e)); });

            await connection.sendFeatureSetCommand('max_data', 8192);
            await connection.sendFeatureSetCommand('max_children', 32);
            await connection.sendFeatureSetCommand('max_depth', 2);
            await connection.sendFeatureSetCommand('notify_ok', 1);
            // Older servers do not know this one: line stepping is used there.
            await connection.sendFeatureSetCommand('step_granularity', this.target.stepGranularity)
                .catch(e => this.host.log(`  step_granularity is not supported by this server (${errorText(e)}); stepping goes line by line`));

            this.sendResponse(response);
            this.sendEvent(new InitializedEvent());
        } catch (e) {
            const why = errorText(e);
            this.host.log(`Could not start the debug session: ${why}`);
            this.closeConnection();
            this.sendErrorResponse(response, {
                id: 2, format: 'IRIS Debug could not connect: {_why}. Check that the server\'s web server supports WebSockets and that /api/atelier is reachable.',
                variables: { _why: why }
            });
        }
    }

    protected async launchRequest(response: DebugProtocol.LaunchResponse, args: LaunchArguments): Promise<void> {
        try {
            this._debugTargetSet = false;
            this._isLaunch = true;
            if (!args.program || !String(args.program).trim()) throw new Error('Nothing to debug: the launch configuration has no "program".');
            const debugTarget = `${this._namespace}:${args.program}`;
            this.host.log(`Debug target: ${debugTarget}`);
            await this.conn.sendFeatureSetCommand('debug_target', debugTarget, true);
        } catch (e) {
            this._debugTargetFailed = true;
            this.fail(response, e, 3);
            return;
        }
        this.sendResponse(response);
        this._debugTargetSet = true;
    }

    protected async attachRequest(response: DebugProtocol.AttachResponse, args: AttachArguments): Promise<void> {
        try {
            this._debugTargetSet = this._isLaunch = false;
            const pid = String(args.processId ?? '').split('@')[0].trim();
            if (!/^\d+$/.test(pid)) throw new Error('Attach needs "processId": the number of the IRIS process to debug.');
            await this.conn.sendFeatureSetCommand('debug_target', `PID:${pid}`);
            // wait for the target to break
            let stopped = await this.isStopped();
            this.sendResponse(response);
            while (!stopped && this._connection && !this._terminated) {
                await new Promise(r => setTimeout(r, 1000));
                stopped = await this.isStopped();
            }
        } catch (e) {
            this._debugTargetFailed = true;
            this.fail(response, e, 3);
            return;
        }
        this._debugTargetSet = true;
    }

    private async isStopped(): Promise<boolean> {
        if (!this._connection) return false;
        try {
            const resp = await this._connection.sendStepIntoCommand();
            if (resp.status === 'stopped') { this.terminate(); return false; }
            return true;
        } catch (e) {
            if (!errorText(e).includes('#6709')) this.terminate();
            return false;
        }
    }

    private async waitForDebugTarget(): Promise<boolean> {
        while (!this._debugTargetSet) {
            if (this._debugTargetFailed || this._terminated || !this._connection) return false;
            await new Promise(r => setTimeout(r, 100));
        }
        return true;
    }

    protected async configurationDoneRequest(response: DebugProtocol.ConfigurationDoneResponse): Promise<void> {
        try {
            if (!this._isLaunch) {
                // The debug agent ignores the first run command of an attach, so send one right away.
                await this.conn.sendRunCommand();
                this.sendResponse(response);
                const event: DebugProtocol.StoppedEvent = new StoppedEvent('entry', this.conn.id);
                event.body.allThreadsStopped = false;
                this.sendEvent(event);
            } else {
                const status = await this.conn.sendRunCommand();
                this.sendResponse(response);
                this.checkStatus(status);
            }
        } catch (e) {
            this.fail(response, e);
        }
    }

    protected async disconnectRequest(response: DebugProtocol.DisconnectResponse): Promise<void> {
        this._debugTargetSet = false;
        const c = this._connection;
        if (!c) { this.sendResponse(response); return; }
        try {
            // detach: ends the program of a launch, lets go of the process of an attach
            const status = await Promise.race([
                c.sendDetachCommand(),
                new Promise<undefined>(r => setTimeout(() => r(undefined), 5000))
            ]);
            this.sendResponse(response);
            if (status) this.checkStatus(status); else this.closeConnection();
        } catch {
            this.sendResponse(response);
            this.closeConnection();
        }
    }

    // ---- breakpoints -----------------------------------------------------------------------------------

    protected async setBreakPointsRequest(response: DebugProtocol.SetBreakpointsResponse, args: DebugProtocol.SetBreakpointsArguments): Promise<void> {
        const wanted = args.breakpoints ?? [];
        const allFailed = (message: string) => {
            response.body = { breakpoints: wanted.map(b => ({ verified: false, line: b.line, message, reason: 'failed' as const })) };
            this.sendResponse(response);
        };
        try {
            if (!(await this.waitForDebugTarget())) { allFailed('The debug session did not start.'); return; }
            const doc = await this.host.docForSource(args.source.path ?? '');
            if (!doc.docName) { allFailed(doc.problem ?? 'Could not tell which class or routine this file is.'); return; }
            const fileName = doc.docName;
            const fileExt = (fileName.split('.').pop() ?? '').toLowerCase();
            const xdebugUri = `dbgp://|${encodeURIComponent(doc.namespace || this._namespace)}|${encodeURIComponent(fileName)}`;

            // drop what the server has for this document, then set the list again
            const current = await this.conn.sendBreakpointListCommand();
            for (const bp of current.breakpoints) {
                if (bp instanceof xdebug.LineBreakpoint && bp.fileUri === fileName) {
                    await this.conn.sendBreakpointRemoveCommand(bp).catch(() => undefined);
                }
            }

            const methods = fileExt === 'cls' ? findMethods(doc.text ?? '') : [];
            const result: DebugProtocol.Breakpoint[] = [];
            for (const bp of wanted) {
                const line = bp.line;
                const failed = (message: string): DebugProtocol.Breakpoint => ({ verified: false, line, message, reason: 'failed' });
                if (bp.hitCondition && !/^[1-9]\d*$/.test(bp.hitCondition.trim())) { result.push(failed('Hit Count must be a positive integer')); continue; }
                let xbp: xdebug.Breakpoint;
                if (fileExt === 'cls') {
                    const at = offsetOfLine(methods, line);
                    if (!at) { result.push(failed('A breakpoint in a class has to be on a line inside a method.')); continue; }
                    xbp = bp.condition
                        ? new xdebug.ClassConditionalBreakpoint(bp.condition, xdebugUri, line, at.method, at.offset, bp.hitCondition)
                        : new xdebug.ClassLineBreakpoint(xdebugUri, line, at.method, at.offset, bp.hitCondition);
                } else if (fileExt === 'mac' || fileExt === 'int') {
                    xbp = bp.condition
                        ? new xdebug.RoutineConditionalBreakpoint(bp.condition, xdebugUri, line, '', line - 1, bp.hitCondition)
                        : new xdebug.RoutineLineBreakpoint(xdebugUri, line, '', line - 1, bp.hitCondition);
                } else {
                    xbp = bp.condition
                        ? new xdebug.ConditionalBreakpoint(bp.condition, xdebugUri, line, bp.hitCondition)
                        : new xdebug.LineBreakpoint(xdebugUri, line, bp.hitCondition);
                }
                try {
                    await this.conn.sendBreakpointSetCommand(xbp);
                    result.push({ verified: true, line });
                } catch (e) {
                    result.push(failed(errorText(e)));
                }
            }
            response.body = { breakpoints: result };
            this.sendResponse(response);
        } catch (e) {
            this.fail(response, e);
        }
    }

    protected dataBreakpointInfoRequest(response: DebugProtocol.DataBreakpointInfoResponse, args: DebugProtocol.DataBreakpointInfoArguments): void {
        const context = args.variablesReference !== undefined ? this._contexts.get(args.variablesReference) : undefined;
        if (context && [0, 1].includes(context.id) && !args.name.includes('(')) {
            response.body = { dataId: args.name, description: args.name };
        } else {
            response.body = { dataId: null, description: 'A watchpoint can only be set on a local variable without subscripts' };
        }
        this.sendResponse(response);
    }

    protected async setDataBreakpointsRequest(response: DebugProtocol.SetDataBreakpointsResponse, args: DebugProtocol.SetDataBreakpointsArguments): Promise<void> {
        try {
            if (!(await this.waitForDebugTarget())) { response.body = { breakpoints: [] }; this.sendResponse(response); return; }
            const current = await this.conn.sendBreakpointListCommand();
            for (const bp of current.breakpoints) {
                if (bp instanceof xdebug.Watchpoint) await this.conn.sendBreakpointRemoveCommand(bp).catch(() => undefined);
            }
            const result: DebugProtocol.Breakpoint[] = [];
            for (const bp of args.breakpoints) {
                try {
                    await this.conn.sendBreakpointSetCommand(new xdebug.Watchpoint(bp.dataId));
                    result.push({ verified: true });
                } catch (e) {
                    result.push({ verified: false, message: errorText(e), reason: 'failed' });
                }
            }
            response.body = { breakpoints: result };
            this.sendResponse(response);
        } catch (e) {
            this.fail(response, e);
        }
    }

    // ---- where the program is --------------------------------------------------------------------------

    protected threadsRequest(response: DebugProtocol.ThreadsResponse): void {
        const id = this._connection?.id ?? 1;
        response.body = { threads: [new Thread(id, 'IRIS process')] };
        this.sendResponse(response);
    }

    protected async stackTraceRequest(response: DebugProtocol.StackTraceResponse): Promise<void> {
        try {
            const stack = await this.conn.sendStackGetCommand();
            const frames: DebugProtocol.StackFrame[] = [];
            for (const frame of stack.stack) {
                const id = this._stackFrameIdCounter++;
                this._stackFrames.set(id, frame);
                let place = `${frame.method}+${frame.methodOffset}`;
                let decoded = frame.fileUri ?? '';
                try { decoded = decodeURI(decoded); } catch { /* keep it as it came */ }
                const m = /^dbgp:\/\/\|([^|]+)\|(.*)$/.exec(decoded);
                if (!m) { frames.push({ id, name: place || decoded || '(unknown)', line: 0, column: 0 }); continue; }
                const [, namespace, docName] = m;
                const src = await this.host.sourceForDoc(docName, namespace).catch(() => ({ path: undefined, text: '' }));
                let line = frame.line + 1;
                if (!src.path || !src.text.length) {
                    // no source: name the place, but give VS Code nothing to try to open (or offer to "create")
                    frames.push({ id, name: place, source: { name: docName, presentationHint: 'deemphasize' }, line, column: 0 });
                    continue;
                }
                const docBase = docName.replace(/\.[A-Za-z]+$/, '');
                if (/\.cls$/i.test(docName) && frame.method !== '') {
                    const mapped = lineOfOffset(findMethods(src.text), frame.method, frame.methodOffset);
                    if (mapped !== undefined) line = mapped;
                    place = `${frame.method}+${frame.methodOffset}^${docBase}`;
                } else {
                    place = routinePlace(src.text, line, docBase) ?? `${place}^${docBase}`;
                }
                const hasCmd = typeof frame.cmdBeginLine === 'number' && typeof frame.cmdEndLine === 'number'
                    && !Number.isNaN(frame.cmdBeginLine) && !Number.isNaN(frame.cmdEndLine);
                const lineDiff = line - frame.line;
                const out: DebugProtocol.StackFrame = { id, name: place, source: new Source(docName, src.path), line, column: hasCmd ? frame.cmdBeginPos! + 1 : 0 };
                if (hasCmd) {
                    const endLine = frame.cmdEndLine! + lineDiff;
                    out.endLine = endLine;
                    // a command that ends at position zero means "the rest of this line"
                    const lineText = src.text.split(/\r?\n/)[endLine - 1] ?? '';
                    out.endColumn = (frame.cmdEndPos === 0 ? lineText.length : frame.cmdEndPos!) + 1;
                }
                frames.push(out);
            }
            response.body = { stackFrames: frames as StackFrame[], totalFrames: frames.length };
            this.sendResponse(response);
        } catch (e) {
            this.fail(response, e);
        }
    }

    protected async scopesRequest(response: DebugProtocol.ScopesResponse, args: DebugProtocol.ScopesArguments): Promise<void> {
        try {
            const frame = this._stackFrames.get(args.frameId);
            if (!frame) throw new Error(`Unknown frameId ${args.frameId}`);
            const contexts = await frame.getContexts();
            response.body = {
                scopes: contexts.map(context => {
                    const ref = this._variableIdCounter++;
                    this._contexts.set(ref, context);
                    return new Scope(context.id < this._contextNames.length ? this._contextNames[context.id] : context.name, ref);
                })
            };
            this.sendResponse(response);
        } catch (e) {
            this.fail(response, e);
        }
    }

    private toVariable(property: xdebug.BaseProperty): DebugProtocol.Variable {
        let variablesReference = 0;
        if (property.hasChildren || property.type === 'array' || property.type === 'object') {
            variablesReference = this._variableIdCounter++;
            if (property instanceof xdebug.Property) this._properties.set(variablesReference, property);
            else if (property instanceof xdebug.EvalResultProperty) this._evalResultProperties.set(variablesReference, property);
        }
        return {
            name: property.name,
            value: formatPropertyValue(property),
            type: property.type,
            variablesReference,
            evaluateName: property instanceof xdebug.Property ? property.fullName : property.name
        };
    }

    private async childrenOf(property: xdebug.Property): Promise<xdebug.Property[]> {
        if (!property.hasChildren) return [];
        if (property.children && property.children.length === property.numberOfChildren) return property.children;
        return property.getChildren();
    }

    protected async variablesRequest(response: DebugProtocol.VariablesResponse, args: DebugProtocol.VariablesArguments): Promise<void> {
        try {
            const ref = args.variablesReference;
            let properties: xdebug.BaseProperty[];
            if (this._contexts.has(ref)) properties = await this._contexts.get(ref)!.getProperties();
            else if (this._properties.has(ref)) properties = await this.childrenOf(this._properties.get(ref)!);
            else if (this._evalResultProperties.has(ref)) {
                const p = this._evalResultProperties.get(ref)!;
                properties = p.hasChildren ? p.children : [];
            } else throw new Error('Unknown variable reference');
            response.body = { variables: properties.map(p => this.toVariable(p)) };
            this.sendResponse(response);
        } catch (e) {
            this.fail(response, e);
        }
    }

    // ---- running ---------------------------------------------------------------------------------------

    /** Looks at the answer to run / step and tells VS Code where things stand. */
    private checkStatus(status: xdebug.StatusResponse): void {
        if (status.status === 'stopped') {
            // a moment for output the program wrote last, which is on its way, to be shown before the session ends
            setTimeout(() => { this.closeConnection(); this.terminate(); }, 40);
            return;
        }
        if (status.status !== 'break') return;
        let reason: 'step' | 'breakpoint' | 'exception' = 'breakpoint';
        let text: string | undefined;
        this._lastException = undefined;
        this._stoppedOnError = false;
        if (status.exception) {
            reason = 'exception';
            const name = status.exception.name || 'Error';
            const message = status.exception.message || '';
            text = message.includes(name) ? message : `${name}${message ? ': ' + message : ''}`;
            this._lastException = { name, message: text };
        } else if (this._lastErrorOutput) {
            // the server reported the stop as a plain break, but the last thing the program printed was an error
            reason = 'exception';
            text = this._lastErrorOutput;
            this._lastException = { name: (/^<[^>]+>/.exec(text) ?? ['Error'])[0], message: text };
        } else if (status.command.indexOf('step') === 0) {
            reason = 'step';
        }
        const alreadyPrinted = !!text && !!this._lastErrorOutput
            && (this._lastErrorOutput.includes(text) || text.includes(this._lastErrorOutput));
        this._lastErrorOutput = undefined;
        // 'exception' makes VS Code draw its red notice under the line; a host that draws its own gets a plain stop
        const ownNotice = reason === 'exception' && !!text && this.host.showsErrorItself(text);
        const event: DebugProtocol.StoppedEvent = new StoppedEvent(ownNotice ? 'error' : reason, status.connection.id, text);
        event.body.allThreadsStopped = false;
        if (text) event.body.description = 'Paused on error';
        this.sendEvent(event);
        if (reason === 'exception' && text) {
            this._stoppedOnError = true;
            if (!alreadyPrinted) this.out(text, 'stderr');
            this.host.stoppedOnError(text);
        }
    }

    protected exceptionInfoRequest(response: DebugProtocol.ExceptionInfoResponse): void {
        const ex = this._lastException;
        response.body = { exceptionId: ex?.name ?? 'Error', description: ex?.message ?? '', breakMode: 'always' };
        this.sendResponse(response);
    }

    private async resume(response: DebugProtocol.Response, command: () => Promise<xdebug.StatusResponse>): Promise<void> {
        try {
            this._stoppedOnError = false;
            this._lastErrorOutput = undefined;
            this.host.resumed();
            const pending = command();
            this.sendResponse(response);
            this.checkStatus(await pending);
        } catch (e) {
            if (this._connection) this.out(`IRIS Debug: ${errorText(e)}`, 'stderr');
        }
    }

    protected continueRequest(response: DebugProtocol.ContinueResponse): Promise<void> {
        if (!this._connection) { this.fail(response, new Error('The debug connection to the server is closed.')); return Promise.resolve(); }
        return this.resume(response, () => this.conn.sendRunCommand());
    }

    protected nextRequest(response: DebugProtocol.NextResponse): Promise<void> {
        if (!this._connection) { this.fail(response, new Error('The debug connection to the server is closed.')); return Promise.resolve(); }
        return this.resume(response, () => this.conn.sendStepOverCommand());
    }

    protected stepInRequest(response: DebugProtocol.StepInResponse): Promise<void> {
        if (!this._connection) { this.fail(response, new Error('The debug connection to the server is closed.')); return Promise.resolve(); }
        return this.resume(response, () => this.conn.sendStepIntoCommand());
    }

    protected stepOutRequest(response: DebugProtocol.StepOutResponse): Promise<void> {
        if (!this._connection) { this.fail(response, new Error('The debug connection to the server is closed.')); return Promise.resolve(); }
        return this.resume(response, () => this.conn.sendStepOutCommand());
    }

    protected async pauseRequest(response: DebugProtocol.PauseResponse): Promise<void> {
        try {
            const status = await this.conn.sendBreakCommand();
            this.sendResponse(response);
            this.checkStatus(status);
        } catch (e) {
            this.fail(response, e);
        }
    }

    // ---- evaluating and setting ------------------------------------------------------------------------

    /** Evaluates an expression in the paused program. Throws when the server reports an error. */
    private async evaluate(expression: string): Promise<xdebug.EvalResultProperty | undefined> {
        const { result } = await this.conn.sendEvalCommand(expression);
        return result;
    }

    /** The value of an expression as text; throws with the error's text when it has none. */
    private async valueOf(expression: string): Promise<string> {
        const r = await this.evaluate(expression);
        if (!r) return '';
        if (r.type === 'undefined') throw new Error(`${UNDEFINED_TEXT}${isLocalTarget(expression) ? ' *' + expression.trim() : ''}`);
        if (r.hasChildren || r.type === 'object' || r.type === 'array') return formatPropertyValue(r);
        const bad = errorValue(r.value);
        if (bad) throw new Error(bad);
        return r.value ?? '';
    }

    /**
     * Gives `name` (a local, with subscripts or not, or an object property) the value of `text`, an ObjectScript
     * expression such as 4.5, "abc" or amount*2. Works for a variable that has no value yet. Returns the value as shown.
     *
     * Servers differ in what they do with the value of a property_set (evaluate it, or store the text as it is), so
     * the first set of a session that can tell the two apart reads the variable back and settles on one.
     */
    private async setValue(level: number, name: string, text: string): Promise<string> {
        const expression = text.trim();
        if (expression === '') throw new Error('Type a value: a number, a "string" in quotes, or any ObjectScript expression.');
        // what the value should become (also catches a typo before anything is changed)
        const wanted = await this.evaluate(expression);
        if (!wanted) throw new Error(`"${expression}" has no value.`);
        if (wanted.type === 'undefined') throw new Error(`${UNDEFINED_TEXT} in the value "${expression}"`);
        const structured = wanted.hasChildren || wanted.type === 'object' || wanted.type === 'array';
        const bad = structured ? undefined : errorValue(wanted.value);
        if (bad) throw new Error(`${bad} in the value "${expression}"`);
        const literal = wanted.value ?? '';

        const send = (payload: string) => this.conn.sendPropertySetByName(level, name, payload);
        const readBack = () => this.evaluate(name);

        // A plain value goes over as the value already worked out above, so the expression runs only once (it may
        // have side effects: $i(^Counter), a method call). A server that evaluates what it is sent gets it as an
        // ObjectScript literal ("text", 4.5); one that stores the text as it is gets the bare value. An object
        // reference can only be handed over as the expression that makes it.
        const first = structured ? expression : this._setMode === 'literal' ? literal : zwValue(literal);
        let refused: string | undefined;
        await send(first).catch(e => { refused = errorText(e); });
        this.sendEvent(new InvalidatedEvent(['variables']));
        if (level !== 0) {
            if (refused) throw new Error(refused);
            return formatPropertyValue(wanted);                       // evaluation is always in the top frame: no check
        }

        let now = await readBack().catch(() => undefined);
        const has = (p: typeof now) => !!p && p.type !== 'undefined' && !p.hasChildren && p.value === literal;
        if (!structured && !refused && now && this._setMode === 'unknown' && first !== literal) {
            if (now.value === literal) this._setMode = 'expression';
            else if (now.value === first) {
                // the text itself was stored: this server wants the finished value
                this._setMode = 'literal';
                this.host.log('  this server stores the text of a set as it is: sending evaluated values from now on');
                await send(literal).catch(() => undefined);
                now = (await readBack().catch(() => undefined)) ?? now;
            }
        }
        if (!structured && !has(now)) {
            // Second way in: a SET command. A server can answer property_set with "success" and leave the variable as
            // it was (or not create it); SET reaches public variables (all variables of code without procedure
            // blocks). Checked against the value wanted, not just "has a value": an old value is not success.
            const was = !now || now.type === 'undefined' ? 'no value' : `the value ${formatPropertyValue(now)}`;
            this.host.log(`  property_set left ${name} with ${was}${refused ? ' (' + refused + ')' : ''}; trying a SET command`);
            await this.evaluate(xecuteExpression(`set ${name}=${zwValue(literal)}`)).catch(() => undefined);
            this.sendEvent(new InvalidatedEvent(['variables']));
            now = await readBack().catch(() => undefined);
            if (!has(now)) {
                const still = !now || now.type === 'undefined' ? 'still has no value' : `is still ${formatPropertyValue(now)}`;
                throw new Error(`${refused ? refused + '. ' : ''}${name} ${still}: the server did not take the new value. ` +
                    'If it is a private variable of a method (procedure block), only the Variables view can change it. ' +
                    'See the IRIS Debug log (Output panel) for what was sent and answered.');
            }
        }
        if (!now || now.type === 'undefined') {
            throw new Error(`${refused ? refused + '. ' : ''}The server did not give ${name} a value. See the IRIS Debug log (Output panel) for what was sent and answered.`);
        }
        return formatPropertyValue(now);
    }

    protected async setExpressionRequest(response: DebugProtocol.SetExpressionResponse, args: DebugProtocol.SetExpressionArguments): Promise<void> {
        try {
            this.requirePaused();
            const name = (args.expression ?? '').trim();
            if (!isSettableExpression(name)) {
                throw new Error(`"${name}" is not something a value can be given to. Use a variable (rate, arr(1,"x")) or an object property (obj.Name).`);
            }
            const value = await this.setValue(this.levelOfFrame(args.frameId), name, args.value ?? '');
            response.body = { value };
            this.sendResponse(response);
        } catch (e) {
            this.fail(response, e);
        }
    }

    protected async setVariableRequest(response: DebugProtocol.SetVariableResponse, args: DebugProtocol.SetVariableArguments): Promise<void> {
        try {
            this.requirePaused();
            const ref = args.variablesReference;
            let fullName = args.name;
            let level = 0;
            if (this._contexts.has(ref)) {
                const context = this._contexts.get(ref)!;
                level = context.stackFrame.level;
                const hit = (await context.getProperties()).find(p => p.name === args.name);
                if (hit) fullName = hit.fullName || hit.name;
            } else if (this._properties.has(ref)) {
                // the row that was edited is a child (a subscript, a property) of this one
                const parent = this._properties.get(ref)!;
                level = parent.context.stackFrame.level;
                const child = (await this.childrenOf(parent)).find(p => p.name === args.name);
                if (!child) throw new Error(`${args.name} is not there any more.`);
                fullName = child.fullName || child.name;
            } else {
                throw new Error('The parts of a computed value cannot be changed. Set the variable itself.');
            }
            const value = await this.setValue(level, fullName, args.value ?? '');
            response.body = { value };
            this.sendResponse(response);
        } catch (e) {
            this.fail(response, e);
        }
    }

    protected async evaluateRequest(response: DebugProtocol.EvaluateResponse, args: DebugProtocol.EvaluateArguments): Promise<void> {
        try {
            this.requirePaused();
            if (args.context === 'repl') {
                response.body = { result: await this.runConsoleLine(args.expression), variablesReference: 0 };
                this.sendResponse(response);
                return;
            }
            // the mouse resting on code must not run anything: only plain references are looked up
            if (args.context === 'hover' && !isPlainReference(args.expression)) {
                this.sendErrorResponse(response, { id: 4, format: 'not evaluated on hover' });
                return;
            }
            response.body = this.evalBody(await this.evaluate(args.expression));
            this.sendResponse(response);
        } catch (e) {
            this.fail(response, e);
        }
    }

    private evalBody(result: xdebug.EvalResultProperty | undefined): DebugProtocol.EvaluateResponse['body'] {
        if (!result) return { result: 'no result', variablesReference: 0 };
        let variablesReference = 0;
        if (result.hasChildren || result.type === 'array' || result.type === 'object') {
            variablesReference = this._variableIdCounter++;
            this._evalResultProperties.set(variablesReference, result);
        }
        return { result: formatPropertyValue(result), type: result.type, variablesReference };
    }

    // ---- the Debug Console -----------------------------------------------------------------------------

    /** One line typed in the Debug Console; what comes back is shown as its result. */
    private async runConsoleLine(input: string): Promise<string> {
        const command = parseConsoleLine(input);
        switch (command.kind) {
            case 'blocked':
                throw new Error(command.reason);
            case 'expr': {
                const r = await this.evaluate(command.expression);
                if (!r) return '';
                if (r.type === 'undefined') return `${UNDEFINED_TEXT}${isLocalTarget(command.expression) ? ' *' + command.expression : ''}`;
                if (r.hasChildren) return (await this.zwrite([command.expression])) || formatPropertyValue(r);
                return formatPropertyValue(r);
            }
            case 'write':
                return this.write(command.args);
            case 'set': {
                const shown: string[] = [];
                for (const a of command.assignments) {
                    const value = await this.setValue(0, a.target, a.expression);
                    shown.push(`${a.target}=${value}`);
                }
                return shown.join('\n');
            }
            case 'zwrite':
                return this.zwrite(command.names);
            case 'xecute':
                return this.xecute(command.code);
        }
    }

    private async write(args: WriteArg[]): Promise<string> {
        let text = '';
        for (const a of args) {
            if (a.kind === 'newline') text += '\n';
            else if (a.kind === 'clear') continue;
            else if (a.kind === 'tab') {
                const column = parseInt(await this.valueOf(a.expression), 10) || 0;
                const lineStart = text.lastIndexOf('\n') + 1;
                text += ' '.repeat(Math.max(0, column - (text.length - lineStart)));
            } else text += await this.valueOf(a.expression);
        }
        return text;
    }

    /** Runs commands the protocol has no word for. They see globals and public variables, not a method's private ones. */
    private async xecute(code: string): Promise<string> {
        const r = await this.evaluate(xecuteExpression(code));
        const bad = r && !r.hasChildren ? (r.type === 'undefined' ? UNDEFINED_TEXT : errorValue(r.value)) : undefined;
        if (bad) throw new Error(bad);
        this.sendEvent(new InvalidatedEvent(['variables']));
        const notes: string[] = [];
        if (!this._xecuteNoteShown) {
            this._xecuteNoteShown = true;
            notes.push('(run through $XECUTE: it reaches globals and public variables, not the private variables of a method)');
        }
        // "kill x" that left x alive: x is private to the method
        const kill = /^(?:k|kill)[ \t]+(.+)$/i.exec(code.trim());
        if (kill) {
            for (const name of kill[1].split(',').map(s => s.trim()).filter(isLocalTarget)) {
                const still = await this.evaluate(name).catch(() => undefined);
                if (still && still.type !== 'undefined') notes.push(`${name} still has a value: it is a private variable of this method, which a command typed here cannot kill.`);
            }
        }
        return notes.join('\n');
    }

    /** Variables the way zwrite prints them: all of the top frame's, or the named ones. */
    private async zwrite(names: string[]): Promise<string> {
        const lines: string[] = [];
        const full = () => lines.length >= ZW_MAX_LINES;
        const stack = await this.conn.sendStackGetCommand();
        const top = stack.stack[0];
        const all: xdebug.Property[] = [];
        const privates = new Set<string>();                        // a method's private (procedure block) variables
        if (top) {
            for (const context of await top.getContexts()) {
                if (context.id > 1) continue;                      // Private and Public; not the class's properties
                const props = await context.getProperties();
                if (context.id === 0) props.forEach(p => privates.add(p.name));
                all.push(...props);
            }
        }
        const print = async (p: xdebug.Property, depth: number): Promise<void> => {
            if (full()) return;
            const label = p.fullName || p.name;
            if (p.type === 'object') { lines.push(`${label}=<OBJECT REFERENCE>[${p.class || 'object'}]`); return; }
            if (!p.hasChildren) { lines.push(`${label}=${p.type === 'undefined' ? UNDEFINED_TEXT : zwValue(p.value ?? '')}`); return; }
            if (depth > 12) { lines.push(`${label}=...`); return; }
            for (const child of await this.childrenOf(p).catch(() => [] as xdebug.Property[])) {
                await print(child, depth + 1);
                if (full()) return;
            }
        };
        if (names.length === 0) {
            for (const p of all) await print(p, 0);
        } else {
            for (const name of names) {
                // A variable or a global, with or without subscripts: the real zwrite runs on the server and prints
                // exactly what Caché / IRIS prints (its output arrives as the program's own output). Something
                // undefined prints nothing, as there. Only a method's private variable, which a command run through
                // $XECUTE cannot see, is read node by node instead (same lines).
                if (/^(\^%?[A-Za-z][\w.]*|%?[A-Za-z]\w*)(\(.*\))?$/.test(name)) {
                    const d = await this.evaluate(`$DATA(${name})`);
                    const bad = d ? errorValue(d.value) : undefined;
                    if (bad) { lines.push(`zw ${name} - Error ${bad}`); continue; }
                    if (!(Number(d?.value) || 0)) continue;
                    const base = name.replace(/\(.*$/, '');
                    if (base.startsWith('^') || !privates.has(base)) {
                        const before = this._stdoutCount;
                        const r = await this.evaluate(xecuteExpression(`zwrite ${name}`));
                        const failed = r && !r.hasChildren ? (r.type === 'undefined' ? UNDEFINED_TEXT : errorValue(r.value)) : undefined;
                        if (failed) { lines.push(`zw ${name} - Error ${failed}`); continue; }
                        for (let i = 0; i < 10 && this._stdoutCount === before; i++) await new Promise(res => setTimeout(res, 50));
                        if (this._stdoutCount !== before) continue;
                    }
                    await this.zwWalk(name, lines);
                    if (full()) break;
                    continue;
                }
                const hit = all.find(p => p.name === name || p.fullName === name);
                if (hit) { await print(hit, 0); continue; }
                const r = await this.evaluate(name);
                if (!r || r.type === 'undefined') { lines.push(`${name}=${UNDEFINED_TEXT}`); continue; }
                if (r.type === 'object') { lines.push(`${name}=<OBJECT REFERENCE>[${r.class || 'object'}]`); continue; }
                if (r.hasChildren) { for (const c of r.children) lines.push(`${c.name}=${c.hasChildren ? formatPropertyValue(c) : zwValue(c.value ?? '')}`); continue; }
                const bad = errorValue(r.value);
                lines.push(bad ? `${name}: ${bad}` : `${name}=${zwValue(r.value ?? '')}`);
            }
        }
        if (full()) lines.push(`... (first ${ZW_MAX_LINES} lines)`);
        return lines.join('\n');
    }

    /** zw of one variable / global: its own value ($DATA odd) and every node below it, in $QUERY order. */
    private async zwWalk(name: string, lines: string[]): Promise<void> {
        const d = await this.evaluate(`$DATA(${name})`);
        const bad = !d ? 'could not be read' : errorValue(d.value);
        if (bad) { lines.push(`${name}: ${bad}`); return; }
        const data = Number(d!.value) || 0;
        if (!data) return;                                          // undefined: zw prints nothing
        // the reference with its subscripts worked out: grid(gn) -> grid("keyGrid")
        const canon = name.includes('(') ? ((await this.evaluate(`$NAME(${name})`))?.value || name) : name;
        if (data % 2) lines.push(this.zwLine(canon, await this.evaluate(canon)));
        if (data < 10) return;
        const below = canon.includes('(') ? canon.slice(0, -1) + ',' : canon + '(';
        let at = canon;
        while (lines.length < ZW_MAX_LINES) {
            const next = (await this.evaluate(`$QUERY(${at})`))?.value ?? '';
            if (!next || errorValue(next) || !next.startsWith(below)) break;
            lines.push(this.zwLine(next, await this.evaluate(next)));
            at = next;
        }
    }

    private zwLine(ref: string, r: xdebug.EvalResultProperty | undefined): string {
        if (!r || r.type === 'undefined') return `${ref}=${UNDEFINED_TEXT}`;
        if (r.type === 'object') return `${ref}=<OBJECT REFERENCE>[${r.class || 'object'}]`;
        const bad = errorValue(r.value);
        return bad ? `${ref}: ${bad}` : `${ref}=${zwValue(r.value ?? '')}`;
    }

    /** `<UNDEFINED>... *rate` in the text of the last stop -> rate */
    public static undefinedName(text: string): string | undefined {
        return undefinedNameIn(text);
    }

    public shutdown(): void {
        this.closeConnection();
        try { this._socket?.terminate(); } catch { /* already closed */ }
        super.shutdown();
    }
}
