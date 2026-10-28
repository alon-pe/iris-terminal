// Pure logic (no `vscode` import) for "Send Selection to IRIS Terminal".
//
// Pipeline:  tokenize -> split into statements -> find the "slots" the user may want to fill in
// (variables, by-reference args, unknown macros, instance-relative refs) -> apply answers ->
// flatten to a single terminal line.
//
// It is a heuristic ObjectScript reader, not a compiler: it knows command abbreviations, string
// literals, comments, brace blocks vs. object literals, and what a command assigns, which is what
// is needed to decide "does this name need a value before the code can run at a terminal prompt?".

export type SlotKind = 'variable' | 'byref' | 'macro' | 'relative';

export interface Edit { start: number; end: number; replacement: string; }

export interface Occurrence {
    start: number;
    end: number;
    text: string;
    kind: SlotKind;
    /** true when the name is the root of `obj.Method(` (only the part before the method is replaced) */
    callRoot: boolean;
    /** true when it sits alone between '(' / ',' and ',' / ')' (a call argument position) */
    argSlot: boolean;
}

export interface Slot {
    key: string;
    kind: SlotKind;
    text: string;
    occurrences: Occurrence[];
    argSlot: boolean;
}

/** A later read of a name that a by-reference argument defines (`.out` ... `out.data`): not asked, renamed along with the argument. */
export interface Dependent { slotKey: string; start: number; end: number; name: string; }

/** A use of the current object (`..Method(`, `..Property`, `$this`) that needs an instance to run at the terminal. */
export interface ObjectRef { start: number; end: number; text: string; /** what follows the object: `Method`, `Prop.Sub`, or '' for a bare $this */ rest: string; }

/** What the editor's class file says: its name and which methods are ClassMethods / instance Methods. */
export interface ClassContext { className: string; classMethods: Set<string>; instanceMethods: Set<string>; }

export interface Analysis {
    slots: Slot[];
    /** `..Name` / `$this` uses that need an object (only when the class is known) */
    objectRefs: ObjectRef[];
    className?: string;
    /** reads of a variable that a by-reference argument fills in; they follow the argument if it is renamed */
    dependents: Dependent[];
    /** universal macros ($$$OK, $$$ISOK, $$$ISERR) translated without asking */
    autoEdits: Edit[];
}

/** Macros that are the same everywhere (defined in the system include files); translated silently. */
export const AUTO_MACROS: Record<string, string> = {
    ok: '1',
    isok: '$system.Status.IsOK',
    iserr: '$system.Status.IsError'
};

// ---------------------------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------------------------

export type TokType = 'ws' | 'str' | 'comment' | 'num' | 'word' | 'rel' | 'byref' | 'macro' | 'automacro' | 'skip' | 'p';

export interface Tok {
    type: TokType;
    start: number;
    end: number;
    text: string;
    nl?: boolean;
    parts?: string[];
}

const ID_START = /[A-Za-z%]/;
const ID_PART = /[A-Za-z0-9%]/;
const DIGIT = /[0-9]/;

export function tokenize(src: string): Tok[] {
    const toks: Tok[] = [];
    const n = src.length;
    let i = 0;

    let parenDepth = 0;               // open ( at this point: a line inside a call's arguments has no dot-block prefix
    const push = (type: TokType, start: number, end: number, extra?: Partial<Tok>) => {
        toks.push({ type, start, end, text: src.slice(start, end), ...extra });
        if (type === 'p') { if (src[start] === '(') parenDepth++; else if (src[start] === ')' && parenDepth > 0) parenDepth--; }
    };
    const eol = (from: number): number => {
        let k = from;
        while (k < n && src[k] !== '\n' && src[k] !== '\r') k++;
        return k;
    };
    const atLineStart = (pos: number): boolean => {
        let k = pos - 1;
        while (k >= 0 && (src[k] === ' ' || src[k] === '\t')) k--;
        return k < 0 || src[k] === '\n' || src[k] === '\r';
    };
    // only spaces, tabs and dots between the line start and pos
    const atLineStartOrDots = (pos: number): boolean => {
        let k = pos - 1;
        while (k >= 0 && (src[k] === ' ' || src[k] === '\t' || src[k] === '.')) k--;
        return k < 0 || src[k] === '\n' || src[k] === '\r';
    };
    const readIdent = (pos: number): number => {
        let k = pos;
        if (k < n && ID_START.test(src[k])) {
            k++;
            while (k < n && ID_PART.test(src[k])) k++;
        }
        return k;
    };
    const readDotted = (pos: number): number => {
        let k = readIdent(pos);
        while (k < n && src[k] === '.' && k + 1 < n && ID_START.test(src[k + 1])) k = readIdent(k + 1);
        return k;
    };
    // index just after the ')' matching the '(' at `open`, or -1
    const matchParen = (open: number): number => {
        let depth = 0;
        let k = open;
        while (k < n) {
            const c = src[k];
            if (c === '"') {
                k++;
                while (k < n) {
                    if (src[k] === '"') {
                        if (src[k + 1] === '"') { k += 2; continue; }
                        break;
                    }
                    k++;
                }
                k++;
                continue;
            }
            if (c === '(') depth++;
            else if (c === ')') { depth--; if (depth === 0) return k + 1; }
            k++;
        }
        return -1;
    };
    const prevNonSpace = (pos: number): string => {
        let k = pos - 1;
        // also across a line break: `.out` on the next line of a call's arguments is still by reference
        while (k >= 0 && (src[k] === ' ' || src[k] === '\t' || (parenDepth > 0 && (src[k] === '\n' || src[k] === '\r')))) k--;
        return k >= 0 ? src[k] : '';
    };

    while (i < n) {
        const c = src[i];

        // whitespace
        if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
            let j = i;
            let nl = false;
            while (j < n && (src[j] === ' ' || src[j] === '\t' || src[j] === '\r' || src[j] === '\n')) {
                if (src[j] === '\n' || src[j] === '\r') nl = true;
                j++;
            }
            push('ws', i, j, { nl });
            i = j;
            continue;
        }

        // comments: ; ... // ... /* ... */ and preprocessor lines (#dim, #define, #include, #; ...)
        if (c === ';' || (c === '/' && src[i + 1] === '/')) {
            const j = eol(i);
            push('comment', i, j);
            i = j;
            continue;
        }
        if (c === '/' && src[i + 1] === '*') {
            const e = src.indexOf('*/', i + 2);
            const j = e < 0 ? n : e + 2;
            push('comment', i, j);
            i = j;
            continue;
        }
        if (c === '#' && src[i + 1] !== '#' && /[A-Za-z;]/.test(src[i + 1] || '') && atLineStart(i)) {
            const j = eol(i);
            push('comment', i, j);
            i = j;
            continue;
        }

        // string literal ("" is an escaped quote)
        if (c === '"') {
            let j = i + 1;
            while (j < n) {
                if (src[j] === '"') {
                    if (src[j + 1] === '"') { j += 2; continue; }
                    break;
                }
                j++;
            }
            const end = Math.min(j + 1, n);
            push('str', i, end);
            i = end;
            continue;
        }

        // $$$Macro, $$extrinsic, $function / $specialvar / $this
        if (c === '$') {
            if (src.startsWith('$$$', i)) {
                let j = i + 3;
                while (j < n && /[A-Za-z0-9_%]/.test(src[j])) j++;
                if (j > i + 3) {
                    const name = src.slice(i + 3, j).toLowerCase();
                    if (Object.prototype.hasOwnProperty.call(AUTO_MACROS, name)) {
                        push('automacro', i, j);
                        i = j;
                        continue;
                    }
                    let end = j;
                    if (src[j] === '(') {
                        const m = matchParen(j);
                        if (m > 0) end = m;
                    }
                    push('macro', i, end);
                    i = end;
                    continue;
                }
                push('p', i, i + 1);
                i++;
                continue;
            }
            if (src[i + 1] === '$') {
                let j = i + 2;
                if (src[j] === '^') {
                    j = readDotted(j + 1);
                } else {
                    j = readIdent(j);
                    if (src[j] === '^') j = readDotted(j + 1);
                }
                push('skip', i, Math.max(j, i + 2));
                i = Math.max(j, i + 2);
                continue;
            }
            let j = i + 1;
            while (j < n && /[A-Za-z]/.test(src[j])) j++;
            if (j > i + 1) {
                const name = src.slice(i + 1, j).toLowerCase();
                let k = j;
                while (k < n && src[k] === '.' && k + 1 < n && ID_START.test(src[k + 1])) k = readIdent(k + 1);
                push(name === 'this' ? 'rel' : 'skip', i, k);
                i = k;
                continue;
            }
            push('p', i, i + 1);
            i++;
            continue;
        }

        // ##class(Pkg.Name) and other ## keywords
        if (c === '#' && src[i + 1] === '#') {
            let j = i + 2;
            while (j < n && /[A-Za-z]/.test(src[j])) j++;
            if (j > i + 2) {
                let end = j;
                if (src.slice(i + 2, j).toLowerCase() === 'class' && src[j] === '(') {
                    const m = matchParen(j);
                    if (m > 0) end = m;
                }
                push('skip', i, end);
                i = end;
                continue;
            }
            push('p', i, i + 1);
            i++;
            continue;
        }

        // global reference: ^Name, ^["ns"]Name, ^|"ns"|Name, ^$ROUTINE
        if (c === '^') {
            let j = i + 1;
            if (src[j] === '$') {
                j++;
                while (j < n && /[A-Za-z]/.test(src[j])) j++;
                push('skip', i, j);
                i = j;
                continue;
            }
            if (src[j] === '[') {
                const e = src.indexOf(']', j);
                if (e > 0) j = e + 1;
            } else if (src[j] === '|') {
                const e = src.indexOf('|', j + 1);
                if (e > 0) j = e + 1;
            }
            let k = j;
            if (k < n && ID_START.test(src[k])) {
                k++;
                while (k < n && (ID_PART.test(src[k]) || (src[k] === '.' && k + 1 < n && ID_START.test(src[k + 1])))) k++;
            }
            if (k > i + 1) {
                push('skip', i, k);
                i = k;
                continue;
            }
            push('p', i, i + 1);
            i++;
            continue;
        }

        // pattern match / write tab: ?1.N, ?3A1"-"3N, ?10
        if (c === '?') {
            let j = i + 1;
            while (j < n) {
                if (/[0-9A-Za-z.]/.test(src[j])) { j++; continue; }
                if (src[j] === '"') {
                    j++;
                    while (j < n) {
                        if (src[j] === '"') {
                            if (src[j + 1] === '"') { j += 2; continue; }
                            break;
                        }
                        j++;
                    }
                    j++;
                    continue;
                }
                if (src[j] === '(') {
                    const m = matchParen(j);
                    if (m > 0) { j = m; continue; }
                }
                break;
            }
            push('skip', i, Math.min(j, n));
            i = Math.min(j, n);
            continue;
        }

        // number (also .5)
        if (DIGIT.test(c) || (c === '.' && DIGIT.test(src[i + 1] || '') && !/[A-Za-z0-9%)\]}"]/.test(src[i - 1] || ''))) {
            let j = i;
            while (j < n && DIGIT.test(src[j])) j++;
            if (src[j] === '.' && DIGIT.test(src[j + 1] || '')) {
                j++;
                while (j < n && DIGIT.test(src[j])) j++;
            }
            if ((src[j] === 'E' || src[j] === 'e') && (DIGIT.test(src[j + 1] || '') || ((src[j + 1] === '+' || src[j + 1] === '-') && DIGIT.test(src[j + 2] || '')))) {
                j += 2;
                while (j < n && DIGIT.test(src[j])) j++;
            }
            push('num', i, j);
            i = j;
            continue;
        }

        // names: variable, property chain a.b.c, label^routine
        if (ID_START.test(c)) {
            const end = readDotted(i);
            if (src[end] === '^' && ID_START.test(src[end + 1] || '')) {
                const e2 = readDotted(end + 1);
                push('skip', i, e2);
                i = e2;
                continue;
            }
            push('word', i, end, { parts: src.slice(i, end).split('.') });
            i = end;
            continue;
        }

        // dots: ..Relative, .byRef, .member after ) ] } "
        if (c === '.') {
            // the dots at the start of a line are the old dot-block prefix (`. s x=1`, `..w x`), one level each
            if (parenDepth === 0 && atLineStartOrDots(i)) {
                push('p', i, i + 1);
                i++;
                continue;
            }
            if (src[i + 1] === '.' && ID_START.test(src[i + 2] || '')) {
                const e = readDotted(i + 2);
                push('rel', i, e);
                i = e;
                continue;
            }
            if (ID_START.test(src[i + 1] || '')) {
                const prev = src[i - 1] || '';
                if (prev === ')' || prev === ']' || prev === '}' || prev === '"') {
                    const e = readDotted(i + 1);
                    push('skip', i, e);
                    i = e;
                    continue;
                }
                const ps = prevNonSpace(i);
                if (ps === '(' || ps === ',') {
                    const e = readIdent(i + 1);
                    push('byref', i, e);
                    i = e;
                    continue;
                }
            }
            push('p', i, i + 1);
            i++;
            continue;
        }

        // anything else: single punctuation character
        push('p', i, i + 1);
        i++;
    }
    return toks;
}

// ---------------------------------------------------------------------------------------------
// Statements
// ---------------------------------------------------------------------------------------------

// ObjectScript commands incl. abbreviations (case-insensitive) -> normalized name.
const COMMANDS: Record<string, string> = {
    b: 'break', break: 'break',
    c: 'close', close: 'close',
    catch: 'catch', continue: 'continue',
    d: 'do', do: 'do',
    e: 'else', else: 'else', elseif: 'elseif',
    f: 'for', for: 'for', finally: 'finally',
    g: 'goto', goto: 'goto',
    h: 'hang', halt: 'halt', hang: 'hang',
    i: 'if', if: 'if',
    j: 'job', job: 'job',
    k: 'kill', kill: 'kill',
    l: 'lock', lock: 'lock',
    m: 'merge', merge: 'merge',
    n: 'new', new: 'new',
    o: 'open', open: 'open',
    p: 'print', print: 'print',
    q: 'quit', quit: 'quit',
    r: 'read', read: 'read',
    return: 'return',
    s: 'set', set: 'set',
    throw: 'throw', try: 'try',
    tc: 'tcommit', tcommit: 'tcommit',
    tro: 'trollback', trollback: 'trollback',
    ts: 'tstart', tstart: 'tstart',
    u: 'use', use: 'use',
    v: 'view', view: 'view',
    w: 'write', write: 'write',
    while: 'while',
    x: 'xecute', xecute: 'xecute',
    zb: 'zbreak', zbreak: 'zbreak',
    zk: 'zkill', zkill: 'zkill',
    zn: 'znspace', znspace: 'znspace',
    zp: 'zprint', zprint: 'zprint',
    zt: 'ztrap', ztrap: 'ztrap',
    zw: 'zwrite', zwrite: 'zwrite'
};

// commands that never take arguments (the next word is always a new statement)
const NO_ARG_CMDS = new Set(['else', 'try', 'continue', 'finally']);
// commands that can open a block directly: `else {`, `try {`, `do {`, `for {`, `catch {`
const BLOCK_CMDS = new Set(['else', 'try', 'do', 'for', 'catch', 'finally']);

interface Stmt {
    cmd: string | null; post: Tok[]; args: Tok[];
    cmdStart: number;        // where the command word (or the expression) starts
    end: number;             // end of its last token (command, postcondition or argument)
    block: boolean;          // followed by a `{` block (`if x {`, `for i=1:1:3 {`)
    line: number;            // logical line (lines joined inside brackets count as one)
}

const isSig = (t: Tok) => t.type !== 'ws' && t.type !== 'comment';
const isP = (t: Tok | undefined, ch: string) => t !== undefined && t.type === 'p' && t.text === ch;

function commandOf(t: Tok): string | undefined {
    if (t.type !== 'word' || !t.parts || t.parts.length !== 1) return undefined;
    return COMMANDS[t.text.toLowerCase()];
}

function splitStatements(toks: Tok[]): Stmt[] {
    const stmts: Stmt[] = [];
    let cur: Stmt | null = null;
    const stack: string[] = [];             // '(' '[' '{obj' '{block'
    const openCount = () => stack.filter(s => s !== '{block').length;
    let atStart = true;
    let afterOperand = false;
    let inPost = false;
    let justCmd = false;
    let lastWsLen = 0;

    let line = 0;
    const startStmt = (cmd: string | null, t: Tok) => {
        cur = { cmd, post: [], args: [], cmdStart: t.start, end: t.end, block: false, line };
        stmts.push(cur);
    };
    const argsEmpty = (s: Stmt) => s.args.every(a => a.type === 'ws');

    for (let i = 0; i < toks.length; i++) {
        const t = toks[i];
        if (t.type === 'comment') continue;
        const depth = openCount();

        if (t.type === 'ws') {
            justCmd = false;
            if (depth === 0 && t.nl) {
                atStart = true; afterOperand = false; cur = null; inPost = false; lastWsLen = 0;
                line++;
                continue;
            }
            if (depth === 0) inPost = false;
            lastWsLen = t.nl ? 2 : t.text.length;
            if (cur) (cur as Stmt).args.push(t);
            continue;
        }

        const wasJustCmd = justCmd;
        justCmd = false;
        const cmdName = commandOf(t);

        if (atStart) {
            if (isP(t, '.')) continue;                                   // dot-block prefix
            if (isP(t, '}')) { if (stack[stack.length - 1] === '{block') stack.pop(); continue; }
            if (isP(t, '{')) { stack.push('{block'); continue; }
            if (cmdName) {
                startStmt(cmdName, t);
                atStart = false; afterOperand = false; justCmd = true; lastWsLen = 0;
                continue;
            }
            startStmt(null, t);
            atStart = false; afterOperand = false;
            // fall through: this token is the first part of an expression statement
        } else if (cur && cmdName && depth === 0) {
            const c = cur as Stmt;
            const noArgs = c.cmd !== null && argsEmpty(c) && !inPost && (NO_ARG_CMDS.has(c.cmd) || lastWsLen >= 2);
            if (afterOperand || noArgs) {
                startStmt(cmdName, t);
                afterOperand = false; justCmd = true; lastWsLen = 0;
                continue;
            }
        }

        const c = cur as Stmt | null;
        if (!c) continue;

        // postcondition: `cmd:expr`
        if (wasJustCmd && isP(t, ':') && c.cmd !== null) { inPost = true; c.end = t.end; continue; }

        const target = inPost ? c.post : c.args;
        let consumed = false;

        if (t.type === 'p') {
            switch (t.text) {
                case '(': stack.push('('); afterOperand = false; break;
                case ')': if (stack[stack.length - 1] === '(') stack.pop(); afterOperand = true; break;
                case '[':
                    if (afterOperand) afterOperand = false;                // contains operator
                    else stack.push('[');                                  // array literal
                    break;
                case ']':
                    if (stack[stack.length - 1] === '[') { stack.pop(); afterOperand = true; }
                    else afterOperand = false;                             // follows operator
                    break;
                case '{': {
                    const blockStart = depth === 0 &&
                        (afterOperand || (c.cmd !== null && BLOCK_CMDS.has(c.cmd) && argsEmpty(c)));
                    if (blockStart) {
                        c.block = true;
                        stack.push('{block');
                        cur = null; atStart = true; afterOperand = false; inPost = false;
                        consumed = true;
                    } else {
                        stack.push('{obj');
                        afterOperand = false;
                    }
                    break;
                }
                case '}':
                    if (stack[stack.length - 1] === '{obj') {
                        stack.pop(); afterOperand = true;
                    } else {
                        if (stack[stack.length - 1] === '{block') stack.pop();
                        cur = null; atStart = true; afterOperand = false; inPost = false;
                        consumed = true;
                    }
                    break;
                case '!': case '#':
                    afterOperand = depth === 0 && (c.cmd === 'write' || c.cmd === 'read');
                    break;
                default: afterOperand = false;
            }
        } else {
            afterOperand = true;
        }
        if (!consumed) { target.push(t); c.end = t.end; }
    }
    return stmts;
}

// ---------------------------------------------------------------------------------------------
// Analysis
// ---------------------------------------------------------------------------------------------

interface RawOcc { start: number; end: number; text: string; kind: SlotKind; callRoot: boolean; }
interface Ctx { assigned: Set<string>; occs: RawOcc[]; autos: Edit[]; byref: Map<string, string>; deps: Dependent[]; cls?: ClassContext; objRefs: ObjectRef[]; }

// Depth-aware walk over argument tokens. `[` after an operand is the "contains" operator, not a bracket.
function scanDepth(a: Tok[], visit: (t: Tok, i: number, depth: number) => void) {
    const stack: string[] = [];
    let afterOperand = false;
    for (let i = 0; i < a.length; i++) {
        const t = a[i];
        if (!isSig(t)) continue;
        visit(t, i, stack.length);
        if (t.type === 'p') {
            if (t.text === '(') { stack.push('('); afterOperand = false; }
            else if (t.text === '{') { stack.push('{'); afterOperand = false; }
            else if (t.text === '[') { if (afterOperand) afterOperand = false; else stack.push('['); }
            else if (t.text === ')') { if (stack[stack.length - 1] === '(') stack.pop(); afterOperand = true; }
            else if (t.text === '}') { if (stack[stack.length - 1] === '{') stack.pop(); afterOperand = true; }
            else if (t.text === ']') { if (stack[stack.length - 1] === '[') { stack.pop(); afterOperand = true; } else afterOperand = false; }
            else afterOperand = false;
        } else {
            afterOperand = true;
        }
    }
}

function splitTop(a: Tok[], sep: string): Tok[][] {
    const cuts: number[] = [];
    scanDepth(a, (t, i, depth) => { if (depth === 0 && isP(t, sep)) cuts.push(i); });
    const out: Tok[][] = [];
    let from = 0;
    for (const c of cuts) { out.push(a.slice(from, c)); from = c + 1; }
    out.push(a.slice(from));
    return out;
}

function findTop(a: Tok[], sep: string): number {
    let r = -1;
    scanDepth(a, (t, i, depth) => { if (r < 0 && depth === 0 && isP(t, sep)) r = i; });
    return r;
}

function findMatching(a: Tok[], openIdx: number): number {
    let d = 0;
    for (let i = openIdx; i < a.length; i++) {
        const t = a[i];
        if (t.type === 'p') {
            if (t.text === '(') d++;
            else if (t.text === ')') { d--; if (d === 0) return i; }
        }
    }
    return -1;
}

// ---------------------------------------------------------------------------------------------
// Class context: `..Method(` / `..Property` / `$this`
// ---------------------------------------------------------------------------------------------

// ClassMethods every persistent / registered class inherits; other %-methods (%Save, %Id, ...) need an instance.
const PERCENT_CLASS_METHODS = new Set(['%new', '%openid', '%open', '%existsid', '%exists', '%deleteid', '%deleteextent',
    '%killextent', '%buildindices', '%purgeindices', '%sortbegin', '%sortend', '%buildindices']);

/** Reads the class name and its ClassMethod / Method declarations from the text of a class file. */
export function parseClassContext(docText: string): ClassContext | undefined {
    const cm = /^[ \t]*Class[ \t]+([%A-Za-z][A-Za-z0-9_.%]*)/im.exec(docText);
    if (!cm) return undefined;
    const classMethods = new Set<string>();
    const instanceMethods = new Set<string>();
    const re = /^[ \t]*(ClassMethod|Method)[ \t]+(?:"([^"\r\n]+)"|([%A-Za-z][A-Za-z0-9%]*))/gim;
    for (let m = re.exec(docText); m; m = re.exec(docText)) {
        const name = (m[2] ?? m[3]).toLowerCase();
        (m[1].toLowerCase() === 'classmethod' ? classMethods : instanceMethods).add(name);
    }
    return { className: cm[1], classMethods, instanceMethods };
}

function isClassMethodCall(cls: ClassContext, name: string): boolean {
    const n = name.toLowerCase();
    if (cls.classMethods.has(n)) return true;
    if (cls.instanceMethods.has(n)) return false;
    if (n.startsWith('%')) return PERCENT_CLASS_METHODS.has(n);
    return true;                      // not declared here (inherited): assume a class method
}

// `..Name(` -> `##class(Cls).Name(` for class methods; anything else that needs the current object is
// recorded, to be replaced once the user says which object to use.
function relRef(ctx: Ctx, t: Tok, isCall: boolean): boolean {
    const cls = ctx.cls;
    if (!cls) return false;
    if (t.text.startsWith('..')) {
        const rest = t.text.slice(2);
        if (isCall && !rest.includes('.') && isClassMethodCall(cls, rest)) {
            ctx.autos.push({ start: t.start, end: t.end, replacement: `##class(${cls.className}).${rest}` });
            return true;
        }
        ctx.objRefs.push({ start: t.start, end: t.end, text: t.text, rest });
        return true;
    }
    ctx.objRefs.push({ start: t.start, end: t.end, text: t.text, rest: t.text.slice(5).replace(/^\./, '') });   // $this[.x]
    return true;
}

function addOcc(ctx: Ctx, tok: Tok, text: string, kind: SlotKind, callRoot = false) {
    ctx.occs.push({ start: tok.start, end: tok.start + text.length, text, kind, callRoot });
}

// `obj.Method(0).Prop` where every call has only literal arguments (numbers, strings): the whole chain is
// one value, so it can be replaced as a whole (`5`). Returns the index of its last token, or -1 when some
// argument is not a literal (the variables inside are asked on their own, so only the object part is).
function literalChainEnd(a: Tok[], j: number): number {
    let last = j;
    for (;;) {
        let open = last + 1;
        while (open < a.length && !isSig(a[open])) open++;
        if (!isP(a[open], '(') || open !== last + 1) break;           // a call must follow directly
        const close = findMatching(a, open);
        if (close < 0) return -1;
        for (let m = open + 1; m < close; m++) {
            const x = a[m];
            if (!isSig(x)) continue;
            const literal = x.type === 'num' || x.type === 'str' || (x.type === 'p' && (x.text === ',' || x.text === '-'));
            if (!literal) return -1;
        }
        last = close;
        const next = a[last + 1];
        if (next && next.type === 'skip' && next.text.startsWith('.') && next.start === a[last].end) last++;   // .Member
        else break;
        if (!isP(a[last + 1], '(')) break;                            // .Member( -> another call
    }
    return last;
}

function analyzeExpr(a: Tok[], ctx: Ctx, labelFirst = false) {
    let first = true;
    for (let j = 0; j < a.length; j++) {
        const t = a[j];
        if (!isSig(t)) continue;
        const isFirst = first;
        first = false;
        switch (t.type) {
            case 'automacro':
                ctx.autos.push({ start: t.start, end: t.end, replacement: AUTO_MACROS[t.text.slice(3).toLowerCase()] });
                break;
            case 'macro': addOcc(ctx, t, t.text, 'macro'); break;
            case 'rel':
                if (!relRef(ctx, t, isP(a[j + 1], '('))) addOcc(ctx, t, t.text, 'relative');
                break;
            case 'byref': {
                addOcc(ctx, t, t.text, 'byref');
                // a by-reference argument is (normally) filled in by the call: later reads of that name are not asked
                const name = t.text.slice(1);
                ctx.assigned.add(name);
                if (!ctx.byref.has(name)) ctx.byref.set(name, `byref:${t.text}`);
                break;
            }
            case 'word': {
                const parts = t.parts!;
                const isCall = isP(a[j + 1], '(');
                // `do label` / `do label(args)` : the first name is an entry point, not a variable
                if (labelFirst && isFirst && parts.length === 1) break;
                if (ctx.assigned.has(parts[0])) {
                    const slotKey = ctx.byref.get(parts[0]);
                    if (slotKey) ctx.deps.push({ slotKey, start: t.start, end: t.start + parts[0].length, name: parts[0] });
                    break;
                }
                if (isCall && parts.length >= 2) {
                    const last = literalChainEnd(a, j);
                    if (last >= 0) {
                        // obj.Get(0).ID -> the whole chain is the variable
                        addOcc(ctx, t, a.slice(j, last + 1).map(x => x.text).join(''), 'variable', true);
                    } else {
                        addOcc(ctx, t, parts.slice(0, -1).join('.'), 'variable', true);   // obj.Method( -> obj
                    }
                } else {
                    addOcc(ctx, t, parts.join('.'), 'variable');
                }
                break;
            }
            default: break;
        }
    }
}

const TARGET_FUNCS = new Set(['$piece', '$p', '$extract', '$e', '$list', '$li', '$bit']);

// A target is written to, not read: its name is not asked for. Subscripts / extra arguments are reads.
function analyzeTarget(a: Tok[], ctx: Ctx): string[] {
    const names: string[] = [];
    const idx = a.findIndex(isSig);
    if (idx < 0) return names;
    const t = a[idx];

    if (isP(t, '(')) {
        const close = findMatching(a, idx);
        const end = close < 0 ? a.length : close;
        for (const seg of splitTop(a.slice(idx + 1, end), ',')) names.push(...analyzeTarget(seg, ctx));
        analyzeExpr(a.slice(end + 1), ctx);
        return names;
    }
    if (t.type === 'skip' && TARGET_FUNCS.has(t.text.toLowerCase()) && isP(a[idx + 1], '(')) {
        const close = findMatching(a, idx + 1);
        const end = close < 0 ? a.length : close;
        splitTop(a.slice(idx + 2, end), ',').forEach((seg, k) => {
            if (k === 0) names.push(...analyzeTarget(seg, ctx));
            else analyzeExpr(seg, ctx);
        });
        analyzeExpr(a.slice(end + 1), ctx);
        return names;
    }
    if (t.type === 'word') {
        names.push(t.parts![0]);
        analyzeExpr(a.slice(idx + 1), ctx);
        return names;
    }
    if (t.type === 'rel') {                                  // set ..Prop = x / set $this.Prop = x
        relRef(ctx, t, false);                               // (needs an object once the class is known)
        analyzeExpr(a.slice(idx + 1), ctx);
        return names;
    }
    analyzeExpr(a, ctx);
    return names;
}

function analyzeStatement(s: Stmt, ctx: Ctx) {
    analyzeExpr(s.post, ctx);
    const a = s.args;
    const assign = (names: string[]) => names.forEach(n => ctx.assigned.add(n));
    switch (s.cmd) {
        case 'set':
            for (const seg of splitTop(a, ',')) {
                const eq = findTop(seg, '=');
                if (eq < 0) { analyzeExpr(seg, ctx); continue; }
                analyzeExpr(seg.slice(eq + 1), ctx);                 // reads first ...
                assign(analyzeTarget(seg.slice(0, eq), ctx));        // ... then the target becomes assigned
            }
            break;
        case 'for': {
            if (a.every(x => !isSig(x))) break;
            const eq = findTop(a, '=');
            if (eq < 0) { analyzeExpr(a, ctx); break; }
            analyzeExpr(a.slice(eq + 1), ctx);
            assign(analyzeTarget(a.slice(0, eq), ctx));
            break;
        }
        case 'new':
            a.forEach(t => { if (t.type === 'word') ctx.assigned.add(t.parts![0]); });
            break;
        case 'kill': case 'zkill': case 'zwrite':
            for (const seg of splitTop(a, ',')) analyzeTarget(seg, ctx);
            break;
        case 'merge':
            for (const seg of splitTop(a, ',')) {
                const eq = findTop(seg, '=');
                if (eq < 0) { analyzeExpr(seg, ctx); continue; }
                analyzeExpr(seg.slice(eq + 1), ctx);
                assign(analyzeTarget(seg.slice(0, eq), ctx));
            }
            break;
        case 'read':
            for (const seg of splitTop(a, ',')) {
                splitTop(seg, ':').forEach((part, k) => {
                    if (k === 0) part.forEach(t => { if (t.type === 'word') ctx.assigned.add(t.parts![0]); });
                    else analyzeExpr(part, ctx);
                });
            }
            break;
        case 'do': case 'goto': case 'job':
            for (const seg of splitTop(a, ',')) analyzeExpr(seg, ctx, true);
            break;
        case 'catch':
            a.forEach(t => { if (t.type === 'word') ctx.assigned.add(t.parts![0]); });
            break;
        default:
            analyzeExpr(a, ctx);
    }
}

export function analyzeSelection(src: string, cls?: ClassContext): Analysis {
    const toks = tokenize(src);
    const ctx: Ctx = { assigned: new Set<string>(), occs: [], autos: [], byref: new Map<string, string>(), deps: [], cls, objRefs: [] };
    for (const s of splitStatements(toks)) analyzeStatement(s, ctx);

    // compute "is this a bare call argument" from the neighbouring significant tokens
    const idxByStart = new Map<number, number>();
    toks.forEach((t, i) => idxByStart.set(t.start, i));
    const sigNeighbour = (from: number, dir: 1 | -1): Tok | undefined => {
        for (let k = from + dir; k >= 0 && k < toks.length; k += dir) if (isSig(toks[k])) return toks[k];
        return undefined;
    };

    ctx.occs.sort((x, y) => x.start - y.start);
    const slots: Slot[] = [];
    const byKey = new Map<string, Slot>();
    for (const o of ctx.occs) {
        const ti = idxByStart.get(o.start);
        let argSlot = false;
        if (ti !== undefined && !o.callRoot) {
            const prev = sigNeighbour(ti, -1);
            const next = sigNeighbour(ti, 1);
            argSlot = (isP(prev, '(') || isP(prev, ',')) && (isP(next, ',') || isP(next, ')'));
        }
        const occ: Occurrence = { ...o, argSlot };
        const key = `${o.kind}:${o.text}`;
        let slot = byKey.get(key);
        if (!slot) {
            slot = { key, kind: o.kind, text: o.text, occurrences: [], argSlot: false };
            byKey.set(key, slot);
            slots.push(slot);
        }
        slot.occurrences.push(occ);
        if (argSlot) slot.argSlot = true;
    }
    ctx.objRefs.sort((a, b) => a.start - b.start);
    return { slots, autoEdits: ctx.autos, dependents: ctx.deps, objectRefs: ctx.objRefs, className: cls?.className };
}

// ---------------------------------------------------------------------------------------------
// Kills on globals (shown in the Fill-in view so a destructive line is never sent without a look)
// ---------------------------------------------------------------------------------------------

/** One `kill` / `zkill` argument that removes global data, as written in the code. */
export interface GlobalKill {
    start: number;
    end: number;
    /** the reference as written: `^g`, `^g(i,"x")`, `@ref` */
    text: string;
    /** no subscripts: the whole global goes */
    whole: boolean;
    /** `kill @x`: what it kills is only known at run time */
    indirect: boolean;
}

/** Every `kill ^g...` / `zkill ^g...` (and `kill @x`) in the code, in order. Process-private `^||x` globals and the
 *  local-only forms (`kill`, `kill x`, `kill (a,b)`) are not listed. Only what is written here is seen: a kill inside a
 *  method the code calls is not. */
export function findGlobalKills(src: string): GlobalKill[] {
    const out: GlobalKill[] = [];
    for (const s of splitStatements(tokenize(src))) {
        if (s.cmd !== 'kill' && s.cmd !== 'zkill') continue;
        for (const seg of splitTop(s.args, ',')) {
            const i = seg.findIndex(isSig);
            if (i < 0) continue;
            const t = seg[i];
            if (t.type === 'skip' && t.text.startsWith('^') && !t.text.startsWith('^$') && !t.text.startsWith('^||')) {
                let end = t.end;
                const next = seg[i + 1];
                const subscripted = isP(next, '(') && next.start === t.end;
                if (subscripted) {
                    const close = findMatching(seg, i + 1);
                    end = close >= 0 ? seg[close].end : seg[seg.length - 1].end;
                }
                out.push({ start: t.start, end, text: src.slice(t.start, end), whole: !subscripted, indirect: false });
            } else if (isP(t, '@')) {
                let last = i;
                for (let k = i + 1; k < seg.length; k++) if (isSig(seg[k])) last = k;
                const end = seg[last].end;
                out.push({ start: t.start, end, text: src.slice(t.start, end), whole: false, indirect: true });
            }
        }
    }
    return out;
}

// ---------------------------------------------------------------------------------------------
// Answers: classification, substitution
// ---------------------------------------------------------------------------------------------

export type AnswerKind = 'empty' | 'invalid' | 'number' | 'string' | 'array' | 'object' | 'byref'
    | 'variable' | 'global' | 'call' | 'expression';

export interface AnswerInfo { kind: AnswerKind; label: string; }

const NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const BYREF_RE = /^\.[%A-Za-z][A-Za-z0-9%]*$/;
const VARIABLE_RE = /^(?:\.\.)?[%A-Za-z][A-Za-z0-9%]*(?:\.[%A-Za-z][A-Za-z0-9%]*)*$/;
const THIS_RE = /^\$this(?:\.[%A-Za-z][A-Za-z0-9%]*)*$/i;

// returns an error text for unbalanced quotes/brackets, else ''
function checkBalance(a: string): string {
    const stack: string[] = [];
    const pairs: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
    for (let i = 0; i < a.length; i++) {
        const c = a[i];
        if (c === '"') {
            i++;
            let closed = false;
            while (i < a.length) {
                if (a[i] === '"') {
                    if (a[i + 1] === '"') { i += 2; continue; }
                    closed = true;
                    break;
                }
                i++;
            }
            if (!closed) return 'Unbalanced quote';
            continue;
        }
        if (c === '(' || c === '[' || c === '{') stack.push(c);
        else if (c === ')' || c === ']' || c === '}') {
            if (stack.pop() !== pairs[c]) return 'Unbalanced brackets';
        }
    }
    return stack.length ? 'Unbalanced brackets' : '';
}

// index of the bracket closing the one at `open` (string-aware), or -1
function matchClose(a: string, open: number): number {
    const stack: string[] = [];
    for (let i = open; i < a.length; i++) {
        const c = a[i];
        if (c === '"') {
            i++;
            while (i < a.length) {
                if (a[i] === '"') {
                    if (a[i + 1] === '"') { i += 2; continue; }
                    break;
                }
                i++;
            }
            continue;
        }
        if (c === '(' || c === '[' || c === '{') stack.push(c);
        else if (c === ')' || c === ']' || c === '}') {
            stack.pop();
            if (stack.length === 0) return i;
        }
    }
    return -1;
}

function stringEnd(a: string, start: number): number {
    let i = start + 1;
    while (i < a.length) {
        if (a[i] === '"') {
            if (a[i + 1] === '"') { i += 2; continue; }
            return i + 1;
        }
        i++;
    }
    return -1;
}

// Operators outside any string/bracket. Whitespace is deliberately not counted.
function hasTopLevelOperator(a: string): boolean {
    let depth = 0;
    for (let i = 0; i < a.length; i++) {
        const c = a[i];
        if (c === '"') {
            const e = stringEnd(a, i);
            if (e < 0) return false;
            i = e - 1;
            continue;
        }
        if (c === '(' || c === '[' || c === '{') { if (depth === 0 && c === '[' && i > 0) return true; depth++; continue; }
        if (c === ')' || c === ']' || c === '}') { depth--; continue; }
        if (depth !== 0) continue;
        if (i === 0 && (c === '+' || c === '-' || c === "'")) continue;     // unary
        if ('+-*/\\#_=<>\'&!?@,:'.includes(c)) return true;
    }
    return false;
}

export function classifyAnswer(raw: string): AnswerInfo {
    const a = raw.trim();
    if (a === '') return { kind: 'empty', label: '' };
    const bad = checkBalance(a);
    if (bad) return { kind: 'invalid', label: bad };
    if (NUMBER_RE.test(a)) return { kind: 'number', label: 'Number' };
    if (a[0] === '"' && stringEnd(a, 0) === a.length) return { kind: 'string', label: 'String' };
    if (a[0] === '[' && matchClose(a, 0) === a.length - 1) return { kind: 'array', label: 'Dynamic array' };
    if (a[0] === '{' && matchClose(a, 0) === a.length - 1) return { kind: 'object', label: 'Dynamic object' };
    if (BYREF_RE.test(a)) return { kind: 'byref', label: 'By reference' };
    if (hasTopLevelOperator(a)) return { kind: 'expression', label: 'Expression — will be wrapped in ( )' };
    if (VARIABLE_RE.test(a) || THIS_RE.test(a)) return { kind: 'variable', label: 'Variable' };
    if (a[0] === '^') return { kind: 'global', label: 'Global reference' };
    return { kind: 'call', label: 'Call / value' };
}

// ObjectScript evaluates strictly left to right with no precedence, so a compound expression
// dropped into the middle of another one must be parenthesised to keep its meaning.
export function formatReplacement(answer: string): string {
    const a = answer.trim();
    return classifyAnswer(a).kind === 'expression' ? `(${a})` : a;
}

export type ObjectMode = 'var' | 'new' | 'openid';

/** The user's choice for the current object: a variable (or expression), a new instance, or an instance opened by id. */
export interface ObjectChoice { mode: ObjectMode; value: string; }

/** The expression for the object, or '' when none was given (the `..` uses are then left as they are). */
export function objectExpression(analysis: Analysis, choice?: ObjectChoice): string {
    if (!choice) return '';
    const v = choice.value.trim();
    if (choice.mode === 'var') return v;
    if (!analysis.className) return '';
    if (choice.mode === 'new') return `##class(${analysis.className}).%New()`;
    return v === '' ? '' : `##class(${analysis.className}).%OpenId(${v})`;
}

// Edits that point the `..` / $this uses at the object. A plain variable is substituted directly; a
// created / opened object (or any other expression) is created once up front when it is used more than
// once, so every use sees the same object.
function objectEdits(src: string, analysis: Analysis, choice?: ObjectChoice): { edits: Edit[]; prefix: string } {
    const expr = objectExpression(analysis, choice);
    if (expr === '' || analysis.objectRefs.length === 0) return { edits: [], prefix: '' };

    const plain = VARIABLE_RE.test(expr) && !expr.startsWith('..');
    const inline = plain || analysis.objectRefs.length === 1 && expr.startsWith('##class(');
    let target = expr;
    let prefix = '';
    if (!inline) {
        const used = new Set((src.match(/[A-Za-z%][A-Za-z0-9%]*/g) ?? []).map(w => w.toLowerCase()));
        let name = 'obj';
        for (let i = 1; used.has(name); i++) name = `obj${i}`;
        target = name;
        prefix = `set ${name}=${expr}\n`;
    }
    const edits = analysis.objectRefs.map(r => ({
        start: r.start, end: r.end, replacement: r.rest === '' ? target : `${target}.${r.rest}`
    }));
    return { edits, prefix };
}

export function applyAnswers(src: string, analysis: Analysis, answers: Record<string, string>, object?: ObjectChoice): string {
    const edits: Edit[] = analysis.autoEdits.slice();
    const obj = objectEdits(src, analysis, object);
    edits.push(...obj.edits);
    for (const slot of analysis.slots) {
        const raw = answers[slot.key];
        if (raw === undefined || raw.trim() === '') continue;     // empty = keep the original text
        const rep = formatReplacement(raw);
        for (const o of slot.occurrences) edits.push({ start: o.start, end: o.end, replacement: rep });
        // `.out` answered with `.B`: later reads of `out` / `out.data` follow to `B` / `B.data`
        if (slot.kind === 'byref' && classifyAnswer(raw).kind === 'byref') {
            const newName = raw.trim().slice(1);
            for (const d of analysis.dependents) {
                if (d.slotKey === slot.key && newName !== d.name) edits.push({ start: d.start, end: d.end, replacement: newName });
            }
        }
    }
    edits.sort((x, y) => y.start - x.start);
    let out = src;
    for (const e of edits) out = out.slice(0, e.start) + e.replacement + out.slice(e.end);
    return obj.prefix + out;
}

// ---------------------------------------------------------------------------------------------
// Fill-in view: the selected code with the variables as inline inputs
// ---------------------------------------------------------------------------------------------

/** One piece of the code shown in the fill-in view: fixed text, or one occurrence of a variable. */
/** `kill` = index into the kills passed to buildFillParts when this piece is part of that kill's reference. */
export type FillPart =
    | { lit: string; kill?: number }
    | { key: string; text: string; first: boolean; kill?: number };

/** The code cut into fixed text and variable occurrences, in order (the first occurrence of each is the one typed into).
 *  Fixed text is also cut at the edges of each kill reference, so the view can mark exactly that text. */
export function buildFillParts(src: string, analysis: Analysis, kills: { start: number; end: number }[] = []): FillPart[] {
    const occs: { start: number; end: number; slot: Slot }[] = [];
    for (const slot of analysis.slots) for (const o of slot.occurrences) occs.push({ start: o.start, end: o.end, slot });
    occs.sort((a, b) => a.start - b.start);

    const killAt = (pos: number): number | undefined => {
        const k = kills.findIndex(r => pos >= r.start && pos < r.end);
        return k < 0 ? undefined : k;
    };
    const cuts = new Set<number>();
    for (const r of kills) { cuts.add(r.start); cuts.add(r.end); }
    const parts: FillPart[] = [];
    const pushLit = (from: number, to: number) => {
        let a = from;
        const inner = [...cuts].filter(c => c > from && c < to).sort((x, y) => x - y);
        for (const c of [...inner, to]) {
            if (c > a) {
                const kill = killAt(a);
                parts.push(kill === undefined ? { lit: src.slice(a, c) } : { lit: src.slice(a, c), kill });
            }
            a = c;
        }
    };

    const seen = new Set<string>();
    let pos = 0;
    for (const o of occs) {
        if (o.start > pos) pushLit(pos, o.start);
        const kill = killAt(o.start);
        const part: FillPart = { key: o.slot.key, text: o.slot.text, first: !seen.has(o.slot.key) };
        if (kill !== undefined) part.kill = kill;
        parts.push(part);
        seen.add(o.slot.key);
        pos = o.end;
    }
    if (pos < src.length) pushLit(pos, src.length);
    return parts;
}

/** Typed values (by slot key) → answers as used by applyAnswers: untouched / empty / same as the original = keep. */
export function fillValuesToAnswers(analysis: Analysis, values: Record<string, string>): Record<string, string> {
    const answers: Record<string, string> = {};
    for (const slot of analysis.slots) {
        const v = (values[slot.key] ?? '').trim();
        answers[slot.key] = v === '' || v === slot.text ? '' : v;
    }
    return answers;
}

// ---------------------------------------------------------------------------------------------
// Flatten to one terminal line
// ---------------------------------------------------------------------------------------------

// ---------------------------------------------------------------------------------------------
// Old line-scoped code -> braces, so it can be joined into one line
// ---------------------------------------------------------------------------------------------
//
// A braceless FOR / IF covers the rest of its own line, and the old dot syntax (`D` at the end of a line, then
// lines starting with `.`) only works line by line. Joined into one terminal line, all of that would change
// meaning (`f i=1:1:3 s x=i` + `w x` would write x three times). So before joining:
//
//   for i=1:1:3 set x=i          ->  for i=1:1:3 { set x=i }
//   if x>2 write x               ->  if x>2 { write x }
//   f i=1:1:3 D                  ->  f i=1:1:3 {
//   .s x=i                           s x=i
//   .if x>2 D                        if x>2 {
//   ..w x,!                          w x,! } }
//
// A QUIT in a dot block leaves just that block. Under a FOR (`f i=1:1:5 d` + `.q:x>3`) that is "go on with the next
// i", so it becomes CONTINUE inside the FOR's braces. Anywhere else (under an IF, or when the block has loops of its
// own) the block becomes `do { ... } while 0`, a loop that runs once, so its QUIT still leaves only the block.
// What cannot be converted safely is only reported (legacyNotes): a braceless ELSE and $TEST read the result of
// an earlier IF, and a label at the start of a line cannot be typed at the prompt.

const DOT_PREFIX = /^([ \t]*)((?:\.[ \t]*)+)/;

interface Insert { at: number; text: string; order: number }

function dotLevels(src: string): { lines: string[]; levels: number[] } {
    const lines = src.split('\n');
    // lines that start inside a call's ( ) continue its arguments: `.out` there is a by-reference argument
    const inParens = new Set<number>();
    let depth = 0, line = 0;
    for (const t of tokenize(src)) {
        if (t.type === 'p') { if (t.text === '(') depth++; else if (t.text === ')' && depth > 0) depth--; }
        if (t.type === 'ws' || t.type === 'comment') {
            for (const ch of t.text) if (ch === '\n') { line++; if (depth > 0) inParens.add(line); }
        } else if (t.text.includes('\n')) {
            for (const ch of t.text) if (ch === '\n') { line++; if (depth > 0) inParens.add(line); }
        }
    }
    const levels = lines.map((l, i) => {
        if (inParens.has(i)) return 0;
        const m = DOT_PREFIX.exec(l);
        return m ? (m[2].match(/\./g) || []).length : 0;
    });
    return { lines, levels };
}

/** A line's text without its dot-block prefix (lines inside a call's ( ) are kept as they are). */
function stripDots(lines: string[], levels: number[]): string[] {
    return lines.map((l, i) => levels[i] > 0 ? l.replace(DOT_PREFIX, (_m, ind: string) => ind) : l);
}

/** The code with dot blocks and line-scoped FOR / IF turned into braces (still on several lines). */
export function convertLegacyBlocks(src: string): string { return analyzeLegacy(src).text; }

const MID_LINE_DO_NOTE = 'A DO with a dot block is followed by more FOR / IF / DO on the same line; that line is sent as it is. Check it, or use Edit.';

function analyzeLegacy(src: string): { text: string; notes: string[] } {
    const notes: string[] = [];
    const { lines: rawLines, levels } = dotLevels(src.replace(/\r\n?/g, '\n'));
    // drop the dots, keep the indentation in front of them
    const lines = stripDots(rawLines, levels);
    const text = lines.join('\n');
    const lineStart: number[] = [];
    { let o = 0; for (const l of lines) { lineStart.push(o); o += l.length + 1; } }
    const lineOf = (pos: number) => { let lo = 0, hi = lineStart.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (lineStart[mid] <= pos) lo = mid; else hi = mid - 1; } return lo; };

    const toks = tokenize(text);
    const stmts = splitStatements(toks);
    if (stmts.length === 0) return { text, notes };
    const sig = toks.filter(isSig);
    // end of the code on a physical line (before a trailing comment)
    const physEnd = (phys: number) => { let e = -1; for (const t of sig) if (lineOf(t.start) === phys) e = Math.max(e, t.end); return e; };
    // the line a `{` block that starts after `pos` closes on
    const blockCloseLine = (pos: number): number => {
        let depth = 0;
        for (const t of sig) {
            if (t.start < pos || t.type !== 'p') continue;
            if (t.text === '{') depth++;
            else if (t.text === '}') { depth--; if (depth === 0) return lineOf(t.start); }
        }
        return lineOf(pos);
    };

    // statements per logical line, and where each logical line's code ends (before a trailing comment)
    const byLine = new Map<number, Stmt[]>();
    for (const s of stmts) { const a = byLine.get(s.line) ?? []; a.push(s); byLine.set(s.line, a); }
    const logicalEnd = (ln: number) => Math.max(...(byLine.get(ln) ?? []).map(s => s.end));
    // the physical line a logical line ends on
    const lastPhysical = (ln: number) => lineOf(logicalEnd(ln));

    const inserts: Insert[] = [];
    const removes: { start: number; end: number }[] = [];

    // 1) dot blocks: an argument-less DO that ends a line, followed by lines one dot deeper
    interface DotBlock { doStmt: Stmt; endLine: number; level: number; useWhile: boolean; post: string; rest: Stmt[]; quits: Stmt[]; continueOk: boolean }
    const blocks = new Map<Stmt, DotBlock>();
    for (const [ln, list] of byLine) {
        const k = list.findIndex(s => s.cmd === 'do' && !s.block && !s.args.some(isSig));
        if (k < 0) continue;
        const last = list[k];
        const rest = list.slice(k + 1);
        // code after the DO on the same line runs after the block: it is moved there, unless it opens scopes itself
        if (rest.some(s => s.cmd === 'for' || s.cmd === 'if' || s.cmd === 'else' || s.cmd === 'do')) { notes.push(MID_LINE_DO_NOTE); continue; }
        const phys = lastPhysical(ln);
        const level = levels[phys];
        let end = phys;
        for (let j = phys + 1; j < lines.length; j++) {
            if (lines[j].trim() === '' && levels[j] === 0) { continue; }
            if (levels[j] > level) end = j; else break;
        }
        if (end === phys) continue;                                 // no dot lines below: leave it
        // a QUIT on the block's own level ends only the block: needs `do { } while 0`
        const inBlock = stmts.filter(s => { const l = lineOf(s.cmdStart); return l > phys && l <= end && levels[l] === level + 1; });
        // the block's own QUITs: not one after a FOR / WHILE on its line (`.f j=1:1:3 q:j>2` ends that loop)
        const isLoop = (s: Stmt) => s.cmd === 'for' || s.cmd === 'while' || (s.cmd === 'do' && s.block);
        const quits = inBlock.filter(q => q.cmd === 'quit' && !(byLine.get(q.line) ?? []).some(s => s.end <= q.cmdStart && isLoop(s)));
        const useWhile = quits.length > 0;
        // CONTINUE can stand for them only if the block has no braced loop of its own (a QUIT could be inside it)
        const continueOk = quits.every(q => !q.args.some(isSig)) && !inBlock.some(s => isLoop(s) && s.block);
        const post = last.post.length ? text.slice(last.post[0].start, last.post[last.post.length - 1].end) : '';
        blocks.set(last, { doStmt: last, endLine: end, level, useWhile, post, rest, quits, continueOk });
    }

    // where a logical line's scope ends: its own end, or the end of the dot block it opens
    const scopeEnd = (ln: number): { at: number; level: number } => {
        const list = byLine.get(ln) ?? [];
        const b = list.map(s => blocks.get(s)).find(x => x);
        const phys = lastPhysical(ln);
        if (!b) {
            // the line ends by opening a { } block that goes on below: the scope runs to the line where it closes
            const lastStmt = list[list.length - 1];
            if (lastStmt && lastStmt.block) {
                const closeLine = blockCloseLine(lastStmt.end);
                if (closeLine > phys) return { at: physEnd(closeLine), level: levels[phys] };
            }
            return { at: logicalEnd(ln), level: levels[phys] };
        }
        const endLn = stmts.filter(s => lineOf(s.cmdStart) <= b.endLine).reduce((m, s) => Math.max(m, s.line), ln);
        if (endLn === ln) return { at: logicalEnd(ln), level: levels[phys] };
        return { at: scopeEnd(endLn).at, level: levels[phys] };
    };

    for (const [ln, list] of byLine) {
        const scope = scopeEnd(ln);
        const lvl = scope.level;
        let mergedInto: Stmt | undefined;                           // a FOR / IF whose braces hold the dot block
        let asContinue = false;                                     // ... a FOR: the block's QUITs become CONTINUE
        for (let k = 0; k < list.length; k++) {
            const s = list[k];
            if ((s.cmd === 'for' || s.cmd === 'if') && !s.block && k < list.length - 1) {
                inserts.push({ at: s.end, text: ' {', order: 0 });
                inserts.push({ at: scope.at, text: ' }', order: lvl * 10 });
                if (mergedInto) continue;
                // the line ends with the DO, and nothing between this FOR / IF and it opens a scope of its own
                const rest = list.slice(k + 1);
                const d = rest[rest.length - 1];
                const b = d && blocks.get(d);
                if (!b || b.post || b.rest.length) continue;
                if (rest.slice(0, -1).some(x => x.cmd === 'for' || x.cmd === 'if' || x.cmd === 'else' || x.cmd === 'do')) continue;
                if (!b.useWhile) mergedInto = d;
                else if (s.cmd === 'for' && b.continueOk) { mergedInto = d; asContinue = true; }
            }
        }
        const b = list.map(s => blocks.get(s)).find(x => x);
        if (!b) continue;
        const last = b.doStmt;
        if (mergedInto === last) {
            // `f i=1:1:3 D` -> `f i=1:1:3 {`: the FOR's braces hold the block, the D goes
            let from = last.cmdStart;
            while (from > 0 && (text[from - 1] === ' ' || text[from - 1] === '\t')) from--;
            removes.push({ start: from, end: last.end });
            if (asContinue) {
                for (const q of b.quits) {
                    const word = /^[A-Za-z]+/.exec(text.slice(q.cmdStart))![0];
                    removes.push({ start: q.cmdStart, end: q.cmdStart + word.length });
                    inserts.push({ at: q.cmdStart, text: 'continue', order: -1 });
                }
            }
            continue;
        }
        // a block with no QUIT and no condition runs straight through: its lines simply follow (no braces)
        const open = b.post ? (b.useWhile ? `if ${b.post} { do {` : `if ${b.post} {`) : (b.useWhile ? 'do {' : '');
        const close = b.useWhile ? (b.post ? ' } while 0 }' : ' } while 0') : (b.post ? ' }' : '');
        removes.push({ start: last.cmdStart, end: last.end });
        inserts.push({ at: last.cmdStart, text: open, order: 0 });
        inserts.push({ at: scope.at, text: close, order: lvl * 10 + 5 });
        if (b.rest.length) {
            // `i x D  w "after"` + `.w "in"`: the rest of the line runs after the block, inside the line's IF / FOR
            const from = last.end;
            const to = logicalEnd(ln);
            removes.push({ start: from, end: to });
            inserts.push({ at: scope.at, text: '  ' + text.slice(from, to).trim(), order: lvl * 10 + 3 });
        }
    }

    if (!inserts.length && !removes.length) return { text, notes };
    // Applied from the end of the text backwards. At the same place, an op applied later lands in front of the
    // earlier ones: removals go first, then lower orders, so deeper blocks (higher order) close first in the text.
    type Op = { at: number; end: number; text: string; order: number };
    const ops: Op[] = [
        ...removes.map(r => ({ at: r.start, end: r.end, text: '', order: -1000 })),
        ...inserts.map(i => ({ at: i.at, end: i.at, text: i.text, order: i.order }))
    ];
    ops.sort((a, b) => b.at - a.at || a.order - b.order);
    let out = text;
    for (const op of ops) out = out.slice(0, op.at) + op.text + out.slice(op.end);
    return { text: out, notes };
}

/** What may not run the same way once joined into one line (shown in the Fill-in tab before anything runs). */
export function legacyNotes(src: string): string[] {
    const notes: string[] = [...new Set(analyzeLegacy(src).notes)];
    const text = src.replace(/\r\n?/g, '\n');
    const stmts = splitStatements(tokenize(text));
    if (stmts.some(s => s.cmd === 'else' && !s.block)) {
        notes.push('An ELSE without braces uses the result ($TEST) of an earlier IF. Check it still does what you mean on one line.');
    }
    if (tokenize(text).some(t => t.type === 'skip' && /^\$t(est)?$/i.test(t.text))) {
        notes.push('The code reads $TEST. Joined into one line, $TEST may come from a different IF than before.');
    }
    const labels: string[] = [];
    for (const line of text.split('\n')) {
        const m = /^([%A-Za-z][A-Za-z0-9]*)(\(|[ \t]|$)/.exec(line);
        if (!m) continue;
        const word = m[1];
        if (COMMANDS[word.toLowerCase()] && m[2] !== '(') continue;        // a command at column 1 (selection started mid-line)
        labels.push(word);
    }
    if (labels.length) {
        notes.push(`${labels.length === 1 ? 'The label ' + labels[0] + ' starts a line' : 'Labels (' + labels.slice(0, 3).join(', ') + ') start lines'}: a label cannot be typed at the prompt. Use Edit to remove it, or Run in Terminal on the label instead.`);
    }
    return notes;
}

/** True when convertLegacyBlocks changes anything (old-style code that is rewritten before it is sent). */
export function hasLegacyBlocks(src: string): boolean {
    const norm = src.replace(/\r\n?/g, '\n');
    const dl = dotLevels(norm);
    const plain = stripDots(dl.lines, dl.levels).join('\n');
    return convertLegacyBlocks(norm) !== plain || plain !== norm;
}

// Comments are removed, line breaks become two spaces (valid between any two ObjectScript statements,
// including argument-less ones), so nothing can execute before the user presses Enter. Old line-scoped code
// (braceless FOR / IF, dot blocks) is first rewritten with braces so it means the same on one line.
export function flattenForTerminal(src: string): string {
    src = convertLegacyBlocks(src);
    let out = '';
    let pendingBreak = false;
    for (const t of tokenize(src)) {
        if (t.type === 'comment') continue;
        if (t.type === 'ws') {
            if (t.nl) pendingBreak = true;
            else if (!pendingBreak && out !== '') out += t.text.replace(/\t/g, ' ');
            continue;
        }
        if (pendingBreak && out !== '') out = out.trimEnd() + '  ';
        pendingBreak = false;
        out += t.text;
    }
    return out.trim();
}

// ---------------------------------------------------------------------------------------------
// Macro definitions from .inc files (used to prefill the prompt for unknown macros)
// ---------------------------------------------------------------------------------------------

export function parseIncDefines(text: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const line of text.split(/\r?\n/)) {
        const m = /^\s*#define\s+([A-Za-z0-9_%]+)\s+(\S.*)$/i.exec(line);
        if (!m) continue;                                          // also skips parameterised: #define Foo(%a) ...
        const val = flattenForTerminal(m[2]);
        if (val === '' || /##(expression|function|continue|lit|quote|safeexpression|unique)/i.test(val)) continue;
        out[m[1].toLowerCase()] = val;
    }
    return out;
}
