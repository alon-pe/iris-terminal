// What a line typed in the Debug Console means. The debug protocol can only evaluate an expression and set a
// variable, so ObjectScript commands are recognised here and carried out with those two (see irisDebugSession.ts).
// Pure text work (no VS Code API).
//
//   amount*2            -> an expression: evaluate it
//   w A                 -> write: evaluate each argument and print the results
//   set A="123",B=A_1   -> set: evaluate each right side, then set each variable
//   zw / zw A           -> print variables the way zwrite does
//   kill A   do ^X ...  -> any other command: run it through $XECUTE
//   halt, goto, quit    -> refused: they would end or derail the program being debugged

export type ConsoleCommand =
    | { kind: 'expr'; expression: string }
    | { kind: 'write'; args: WriteArg[] }
    | { kind: 'set'; assignments: { target: string; expression: string }[] }
    | { kind: 'zwrite'; names: string[] }
    | { kind: 'xecute'; code: string }
    | { kind: 'blocked'; reason: string };

export type WriteArg =
    | { kind: 'newline' }
    | { kind: 'clear' }
    | { kind: 'tab'; expression: string }
    | { kind: 'expr'; expression: string };

/** command name (lower case) -> what it is */
const COMMANDS: Record<string, string> = {
    w: 'write', write: 'write',
    s: 'set', set: 'set',
    zw: 'zwrite', zwrite: 'zwrite',
    k: 'kill', kill: 'kill',
    d: 'do', do: 'do',
    i: 'if', if: 'if',
    f: 'for', for: 'for',
    m: 'merge', merge: 'merge',
    n: 'new', new: 'new',
    l: 'lock', lock: 'lock',
    x: 'xecute', xecute: 'xecute',
    h: 'hang', hang: 'hang',
    zk: 'zkill', zkill: 'zkill',
    ts: 'tstart', tstart: 'tstart',
    tc: 'tcommit', tcommit: 'tcommit',
    tro: 'trollback', trollback: 'trollback',
    j: 'job', job: 'job',
    o: 'open', open: 'open',
    u: 'use', use: 'use',
    c: 'close', close: 'close',
    r: 'read', read: 'read',
    while: 'while',
    try: 'try', throw: 'throw',
    zn: 'znspace', znspace: 'znspace',
    g: 'goto', goto: 'goto',
    q: 'quit', quit: 'quit',
    ret: 'return', return: 'return',
    b: 'break', break: 'break',
    halt: 'halt',
    zq: 'zquit', zquit: 'zquit',
    zt: 'ztrap', ztrap: 'ztrap'
};

/** commands that make sense without an argument */
const BARE_OK = new Set(['zwrite', 'tstart', 'tcommit', 'trollback', 'halt', 'quit', 'return', 'break', 'goto']);

const REFUSED: Record<string, string> = {
    halt: 'HALT would end the process you are debugging. Use Stop in the debug toolbar.',
    goto: 'GOTO would move the program somewhere else. Use Continue / Step in the debug toolbar.',
    quit: 'QUIT cannot be run from here. Use Step Out or Continue in the debug toolbar.',
    return: 'RETURN cannot be run from here. Use Step Out or Continue in the debug toolbar.',
    break: 'BREAK is what you are already in. Use breakpoints and the debug toolbar.',
    zquit: 'ZQUIT would unwind the program you are debugging.',
    ztrap: 'ZTRAP would raise an error in the program you are debugging.',
    read: 'READ waits for input that cannot be typed here.',
    znspace: 'Changing the namespace would change it for the program you are debugging.',
    job: 'JOB is not run from the Debug Console.'
};

/** Splits at `sep` characters that are outside "strings" and outside ( ) { } [ ]. Pieces are trimmed. */
export function splitTop(s: string, sep = ','): string[] {
    const out: string[] = [];
    let cur = '';
    let depth = 0;
    let inStr = false;
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (inStr) {
            cur += c;
            if (c === '"') { if (s[i + 1] === '"') { cur += '"'; i++; } else inStr = false; }
            continue;
        }
        if (c === '"') { inStr = true; cur += c; continue; }
        if (c === '(' || c === '{' || c === '[') depth++;
        else if (c === ')' || c === '}' || c === ']') depth--;
        else if (c === sep && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
        cur += c;
    }
    out.push(cur.trim());
    return out;
}

/** The index of the first `=` that is outside strings and brackets and is an assignment (not '=, <=, >=, ==). */
function assignmentAt(s: string): number {
    let depth = 0;
    let inStr = false;
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (inStr) { if (c === '"') { if (s[i + 1] === '"') i++; else inStr = false; } continue; }
        if (c === '"') { inStr = true; continue; }
        if (c === '(' || c === '{' || c === '[') depth++;
        else if (c === ')' || c === '}' || c === ']') depth--;
        else if (c === '=' && depth === 0) return i;
    }
    return -1;
}

const LOCAL_NAME = /^[%A-Za-z][A-Za-z0-9]*$/;

/** A local variable, with subscripts or not: rate, arr(1,"x"). Not a global, a property or a $function. */
export function isLocalTarget(s: string): boolean {
    const t = s.trim();
    const open = t.indexOf('(');
    if (open < 0) return LOCAL_NAME.test(t);
    if (!LOCAL_NAME.test(t.slice(0, open)) || !t.endsWith(')')) return false;
    // the ( that opens the subscripts must be the one the last ) closes
    let depth = 0;
    let inStr = false;
    for (let i = open; i < t.length; i++) {
        const c = t[i];
        if (inStr) { if (c === '"') { if (t[i + 1] === '"') i++; else inStr = false; } continue; }
        if (c === '"') inStr = true;
        else if (c === '(') depth++;
        else if (c === ')') { depth--; if (depth === 0 && i !== t.length - 1) return false; }
    }
    return depth === 0 && !inStr;
}

/** Something a value can be given to from the Watch view: a local (with subscripts or not) or an object property. */
export function isSettableExpression(s: string): boolean {
    const t = s.trim();
    if (isLocalTarget(t)) return true;
    return /^[%A-Za-z][A-Za-z0-9]*(\.[%A-Za-z][A-Za-z0-9]*)+$/.test(t);
}

/** Text that is safe to evaluate when the mouse merely rests on it: a name, a property chain, a global name. */
export function isPlainReference(s: string): boolean {
    return /^\^?[%A-Za-z][A-Za-z0-9.]*$/.test(s.trim()) && !/\.$/.test(s.trim());
}

function parseWrite(rest: string): WriteArg[] {
    const args: WriteArg[] = [];
    for (const piece of splitTop(rest)) {
        // format characters can be chained without commas: !!  #!  ?10
        let p = piece;
        while (p !== '') {
            if (p[0] === '!') { args.push({ kind: 'newline' }); p = p.slice(1).trim(); continue; }
            if (p[0] === '#') { args.push({ kind: 'clear' }); p = p.slice(1).trim(); continue; }
            if (p[0] === '?') { args.push({ kind: 'tab', expression: p.slice(1).trim() }); p = ''; continue; }
            args.push({ kind: 'expr', expression: p });
            p = '';
        }
    }
    return args;
}

/** ObjectScript code as a string literal: " doubled, wrapped in quotes. */
export function quoteString(s: string): string {
    return '"' + s.replace(/"/g, '""') + '"';
}

/** The expression that runs `code` (one line of commands) and returns 1. */
export function xecuteExpression(code: string): string {
    return `$XECUTE(${quoteString(code + ' quit 1')})`;
}

export function parseConsoleLine(input: string): ConsoleCommand {
    const line = input.trim();
    const m = /^([A-Za-z]+)(:\S+)?(?:[ \t]+([\s\S]*))?$/.exec(line);
    if (!m) return { kind: 'expr', expression: line };
    const command = COMMANDS[m[1].toLowerCase()];
    const postCondition = m[2];
    const rest = (m[3] ?? '').trim();
    // a bare word is a variable to look at, unless it is a command that works without an argument
    if (!command || (rest === '' && !BARE_OK.has(command))) return { kind: 'expr', expression: line };
    // `d - 1`, `s = 5`, `i + 1`: a variable that happens to be named like a command, used in an expression
    if (!postCondition && /^[=/\\_<>&|\]]/.test(rest) && m[1].length <= 2) return { kind: 'expr', expression: line };
    if (REFUSED[command]) return { kind: 'blocked', reason: REFUSED[command] };
    if (postCondition) return { kind: 'xecute', code: line };

    if (command === 'write') return { kind: 'write', args: parseWrite(rest) };
    if (command === 'zwrite') return { kind: 'zwrite', names: rest === '' ? [] : splitTop(rest).filter(x => x !== '') };
    if (command === 'set') {
        const assignments: { target: string; expression: string }[] = [];
        for (const piece of splitTop(rest)) {
            const eq = assignmentAt(piece);
            const target = eq > 0 ? piece.slice(0, eq).trim() : '';
            const expression = eq > 0 ? piece.slice(eq + 1).trim() : '';
            // anything but "local = value" (globals, properties, $piece(...)=, (a,b)=) goes to the server as it is
            if (!target || expression === '' || !isLocalTarget(target)) return { kind: 'xecute', code: line };
            assignments.push({ target, expression });
        }
        return { kind: 'set', assignments };
    }
    return { kind: 'xecute', code: line };
}

/** A value the way zwrite prints it: numbers bare, everything else in quotes. */
export function zwValue(value: string): string {
    return canonicalNumber(value) ? value : quoteString(value);
}

/** "5", "-1.5", ".5": a number as ObjectScript itself would write it (no leading zeros, no trailing .0). */
function canonicalNumber(v: string): boolean {
    return /^-?(?:0|[1-9]\d*)?(?:\.\d*[1-9])?$/.test(v) && v !== '' && v !== '-';
}

/** `<UNDEFINED>zMonthly+3^Loan.Calc.1 *rate` -> rate ; `<UNDEFINED> *arr(1,"x")` -> arr(1,"x") */
export function undefinedNameIn(text: string): string | undefined {
    const m = /<UNDEFINED>[^\r\n*]*\*\s*([%A-Za-z][A-Za-z0-9]*(?:\([^\r\n]*\))?)/.exec(text);
    return m ? m[1].trim() : undefined;
}

/** The first `<ERRORNAME>location` in a piece of program output, if any. */
export function errorIn(text: string): string | undefined {
    const m = /<[A-Z][A-Z ]{2,}>[^\r\n]*/.exec(text);
    return m ? m[0].trim() : undefined;
}
