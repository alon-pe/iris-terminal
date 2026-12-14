// The Global Watch pattern language: parse a pattern like  ^g(2:5,,["out"  and describe it in words.
//
// This file is written so that it can run in two places from one source: in the extension (imported by
// globalWatch.ts) and inside the Global Watch page (scripts/embed-media.js transpiles it to plain JavaScript and
// puts it into media/globalWatch.html at the {{PATTERN_JS}} marker). So: no imports, no TypeScript-only runtime
// features (enums, namespaces), nothing but plain functions and constants.
//
// Syntax, per subscript slot (slots are separated by commas):
//     (empty)        any value
//     "text" 5       exactly that value (text needs both quotes, numbers do not)
//     2:5  :5  2:    a number range, both ends included (one end may be left out)
//     >2 >=2 <5 <=5 comparisons (numbers)
//     ["out"         contains            '["out"   does not contain
//     ]"abc"         sorts after         ']"abc"   does not sort after
//     "ab"*          starts with
//     '="x"  '=5     is not
//     ?3N  ?1A.AN    ObjectScript pattern match     '?3N  does not match
//     {"abc","bbb",7,2:5,"x"*}   any one of the listed values / ranges / prefixes
// No closing ) = "that level and everything below"; a closing ) = exactly that level.
// A namespace may lead the reference:  ^["ACC"]g(...)   or   ^|"ACC"|g(...)
//
// A value filter may follow the pattern after =  (the same language as the WB Global Watch page):
//     ^g(,400)=["abc"         a rule on the whole value - the same rules as a subscript
//     =$P2="abc"  =$P2=5  =$P2={"",0}  =$P2["abc"  =$P2'["abc"  =$P3=2:5  =$P1>100  =$P4'=""  =$P2]"M"  =$P2?3N
//     =$P3=$P5:$P9           a number range whose ends are pieces (or numbers)
//     =$P3<$P4  =$P1=$P6     two pieces compared:  = '= < <= > >= [ '[ ] ']
//     =+$P4=0                the piece as a number (ObjectScript +)
//     =($P3<$P4)&&($P5=2)    && (or &), || (or |), ! (or '), ( )
// $P splits the value by the delimiter chosen in the page. Only nodes that hold a value can match.

export type Item =
    | { type: 'n'; value: string }
    | { type: 's'; value: string }
    | { type: 'range'; lo: string | null; hi: string | null; loInc: boolean; hiInc: boolean }
    | { type: 'starts'; value: string };

export type PatternSlot =
    | null                                                  // any value
    | Item
    | { type: 'neq'; value: string; num: boolean }
    | { type: 'contains'; value: string; not: boolean }
    | { type: 'follows'; value: string; not: boolean }
    | { type: 'match'; value: string; not: boolean }
    | { type: 'list'; items: Item[] };

export type CmpOp = '=' | "'=" | '<' | '<=' | '>' | '>=' | '[' | "'[" | ']' | "']";
/** One end of a range whose ends may be pieces:  $P3=$P5:9  */
export type FilterEnd = { piece: number } | { num: string };
/** The value filter as a tree. p = the piece it looks at (0 = the whole value); plus = taken as a number (+$P2). */
export type FilterNode =
    | { t: 'and' | 'or'; a: FilterNode; b: FilterNode }
    | { t: 'not'; a: FilterNode }
    | { t: 'cond'; p: number; plus: boolean; rule: Exclude<PatternSlot, null> }
    | { t: 'cmp'; p: number; plus: boolean; op: CmpOp; q: number }
    | { t: 'prange'; p: number; plus: boolean; lo: FilterEnd | null; hi: FilterEnd | null };

export interface Pattern {
    name: string;            // global name without the ^
    namespace?: string;      // from ^["NS"]name, if the reference carries one
    slots: PatternSlot[];    // empty = the whole global
    closed: boolean;         // true: exactly slots.length levels; false: that level and everything below
    filter?: FilterNode;     // the value filter (after =), if there is one
}

export type PatternResult = { ok: true; pattern: Pattern } | { ok: false; error: string };

export const NS_RE = /^[%A-Za-z0-9_-]+$/;
export const MAX_LIST_ITEMS = 100;

const ORD = ['', '1st', '2nd', '3rd'];
export function ordinal(i: number): string { return ORD[i] !== undefined ? ORD[i] : i + 'th'; }

const NUM = /^-?\d+(\.\d+)?$/;
const QUOTE_ERR = 'Close the quote: text subscripts need both quotes (numbers do not)';

type Quoted = { ok: true; value: string; rest: string } | { ok: false; error: string };

/** Reads a "quoted string" at the start of s ("" is a quote inside). */
function readQuoted(s: string): Quoted {
    if (s[0] !== '"') return { ok: false, error: 'Expected "text" in quotes' };
    let i = 1;
    let value = '';
    for (;;) {
        if (i >= s.length) return { ok: false, error: QUOTE_ERR };
        if (s[i] === '"') {
            if (s[i + 1] === '"') { value += '"'; i += 2; continue; }
            break;
        }
        value += s[i++];
    }
    if (/[\u0000-\u001f]/.test(value)) return { ok: false, error: 'Control characters are not allowed in a subscript' };
    return { ok: true, value, rest: s.slice(i + 1) };
}

/** Splits at commas that are outside quotes, parentheses and braces. */
function splitTop(s: string): string[] {
    const out: string[] = [];
    let cur = '';
    let inQ = false;
    let depth = 0;
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (c === '"') {
            if (inQ && s[i + 1] === '"') { cur += '""'; i++; continue; }
            inQ = !inQ; cur += c; continue;
        }
        if (!inQ) {
            if (c === '(' || c === '{') depth++;
            else if (c === ')' || c === '}') depth--;
            else if (c === ',' && depth === 0) { out.push(cur); cur = ''; continue; }
        }
        cur += c;
    }
    out.push(cur);
    return out;
}

type ItemResult = { ok: true; item: Item } | { ok: false; error: string };

/** A single value, a number range or a "prefix"* - what may stand alone in a slot or inside { }. */
function parseItem(raw: string): ItemResult {
    const s = raw.trim();
    if (s[0] === '"') {
        const q = readQuoted(s);
        if (!q.ok) return q;
        const rest = q.rest.trim();
        if (rest === '') return { ok: true, item: { type: 's', value: q.value } };
        if (rest === '*') {
            if (q.value === '') return { ok: false, error: 'Starts-with needs some text: "abc"*' };
            return { ok: true, item: { type: 'starts', value: q.value } };
        }
        if (rest[0] === ':') return { ok: false, error: 'A range (2:5) works on numbers only' };
        return { ok: false, error: 'Unexpected text after the closing quote: ' + rest };
    }
    if (NUM.test(s)) return { ok: true, item: { type: 'n', value: s } };
    const colon = s.indexOf(':');
    if (colon >= 0) {
        const lo = s.slice(0, colon).trim();
        const hi = s.slice(colon + 1).trim();
        if (lo.includes('"') || hi.includes('"')) return { ok: false, error: 'A range (2:5) works on numbers only' };
        if ((lo !== '' && !NUM.test(lo)) || (hi !== '' && !NUM.test(hi))) return { ok: false, error: 'A range needs numbers, like 2:5' };
        if (lo === '' && hi === '') return { ok: false, error: 'A range needs at least one number, like 2:5, :5 or 2:' };
        if (lo !== '' && hi !== '' && Number(lo) > Number(hi)) return { ok: false, error: 'The range ' + lo + ':' + hi + ' is backwards (the first number must not be bigger)' };
        return { ok: true, item: { type: 'range', lo: lo === '' ? null : lo, hi: hi === '' ? null : hi, loInc: true, hiInc: true } };
    }
    return { ok: false, error: s + ' must be "text" or a number' };
}

/** The ObjectScript pattern-match codes: counts, A C E L N P U, "literals", (alternatives). */
function validMatchPattern(p: string): string | null {
    if (p === '') return 'Write a pattern after ?, for example ?3N or ?1A.AN';
    let inQ = false;
    let depth = 0;
    for (let i = 0; i < p.length; i++) {
        const c = p[i];
        if (c === '"') {
            if (inQ && p[i + 1] === '"') { i++; continue; }
            inQ = !inQ; continue;
        }
        if (inQ) { if (/[\u0000-\u001f]/.test(c)) return 'Control characters are not allowed in a pattern'; continue; }
        if (c === '(') depth++;
        else if (c === ')') { depth--; if (depth < 0) return 'Unbalanced ) in the pattern'; }
        else if (!/[0-9.,ACELNPUacelnpu]/.test(c)) return 'The pattern may only use counts, the codes A C E L N P U, "text" and ( ) , - got ' + c;
    }
    if (inQ) return 'Close the quote inside the pattern';
    if (depth !== 0) return 'Unbalanced ( in the pattern';
    return null;
}

type SlotResult = { ok: true; slot: PatternSlot } | { ok: false; error: string };

function parseSlot(raw: string): SlotResult {
    let s = raw.trim();
    if (s === '') return { ok: true, slot: null };

    if (s[0] === '{') {
        if (s[s.length - 1] !== '}') return { ok: false, error: 'Close the list with }' };
        const parts = splitTop(s.slice(1, -1)).map(x => x.trim()).filter(x => x !== '');
        if (parts.length === 0) return { ok: false, error: 'The list { } is empty' };
        if (parts.length > MAX_LIST_ITEMS) return { ok: false, error: 'A list can hold at most ' + MAX_LIST_ITEMS + ' entries' };
        const items: Item[] = [];
        for (const part of parts) {
            const r = parseItem(part);
            if (!r.ok) return { ok: false, error: 'In the list: ' + r.error };
            items.push(r.item);
        }
        return { ok: true, slot: { type: 'list', items } };
    }

    let not = false;
    if (s[0] === "'") {
        not = true;
        s = s.slice(1).trim();
        if (s === '' || '[]?='.indexOf(s[0]) < 0) return { ok: false, error: "After ' use [ (contains), ] (sorts after), ? (pattern) or = (is)" };
    }
    const op = s[0];

    if (op === '[' || op === ']') {
        const q = readQuoted(s.slice(1).trim());
        if (!q.ok) return q;
        if (q.rest.trim() !== '') return { ok: false, error: 'Unexpected text after the closing quote: ' + q.rest.trim() };
        if (op === '[' && q.value === '') return { ok: false, error: 'Contains needs some text: ["abc"' };
        return { ok: true, slot: { type: op === '[' ? 'contains' : 'follows', value: q.value, not } };
    }
    if (op === '?') {
        const pat = s.slice(1).trim();
        const bad = validMatchPattern(pat);
        if (bad) return { ok: false, error: bad };
        return { ok: true, slot: { type: 'match', value: pat, not } };
    }
    if (op === '=') {
        const lit = s.slice(1).trim();
        if (lit[0] === '"') {
            const q = readQuoted(lit);
            if (!q.ok) return q;
            if (q.rest.trim() !== '') return { ok: false, error: 'Unexpected text after the closing quote: ' + q.rest.trim() };
            return { ok: true, slot: { type: 'neq', value: q.value, num: false } };
        }
        if (NUM.test(lit)) return { ok: true, slot: { type: 'neq', value: lit, num: true } };
        return { ok: false, error: "After '= write \"text\" or a number" };
    }
    if (op === '>' || op === '<') {
        const inc = s[1] === '=';
        const num = s.slice(inc ? 2 : 1).trim();
        if (!NUM.test(num)) return { ok: false, error: 'After ' + op + (inc ? '=' : '') + ' write a number, like ' + op + '5' };
        return {
            ok: true,
            slot: op === '>'
                ? { type: 'range', lo: num, hi: null, loInc: inc, hiInc: false }
                : { type: 'range', lo: null, hi: num, loInc: false, hiInc: inc }
        };
    }
    const r = parseItem(s);
    return r.ok ? { ok: true, slot: r.item } : r;
}

const EXT_NS = /^\^(?:\[\s*"([^"]*)"\s*\]|\|\s*"([^"]*)"\s*\|)/;

/** Splits a leading ["NS"] / |"NS"| off a reference: ^["ACC"]g(1) -> { namespace: "ACC", text: "^g(1)" }. */
export function splitNamespace(text: string): { namespace?: string; text: string } {
    const t = text.trim();
    const m = EXT_NS.exec(t);
    if (!m) return { text: t };
    const ns = m[1] !== undefined ? m[1] : m[2];
    return { namespace: ns, text: '^' + t.slice(m[0].length) };
}

export function parsePattern(text: string): PatternResult {
    let t = text.trim();
    let namespace: string | undefined;
    if (/^\^(\[|\|)/.test(t)) {
        const sp = splitNamespace(t);
        if (sp.namespace === undefined) return { ok: false, error: 'A namespace goes in quotes before the global name: ^["ACC"]mtemp' };
        if (!NS_RE.test(sp.namespace)) return { ok: false, error: '"' + sp.namespace + '" is not a valid namespace name' };
        namespace = sp.namespace;
        t = sp.text;
    }
    const m = /^\^(%?[A-Za-z][A-Za-z0-9.]*)([\s\S]*)$/.exec(t);
    if (!m) return { ok: false, error: 'A pattern must start with ^ and a global name, e.g. ^mtemp' };
    const name = m[1];
    let rest = m[2].replace(/^\s+/, '');
    let filterText: string | undefined;
    const base = (slots: PatternSlot[], closed: boolean): PatternResult => {
        const pattern: Pattern = namespace !== undefined ? { name, namespace, slots, closed } : { name, slots, closed };
        if (filterText !== undefined) {
            if (filterText === '') return { ok: false, error: 'Write a condition after =, like =["abc" or =$P2="abc"' };
            const f = parseFilter(filterText);
            if (!f.ok) return { ok: false, error: 'Value filter: ' + f.error };
            pattern.filter = f.filter;
        }
        return { ok: true, pattern };
    };
    // the whole global with a value filter:  ^g=["abc"
    if (rest[0] === '=') { filterText = rest.slice(1).trim(); return base([], false); }
    if (rest === '') return base([], false);
    if (rest[0] !== '(') return { ok: false, error: 'Expected ( after the global name' };
    rest = rest.slice(1);
    let closed = false;

    // Walk the text once: split on commas outside quotes/brackets, and notice the closing ) of the reference.
    const rawSlots: string[] = [];
    let cur = '';
    let inQ = false;
    let depth = 0;
    for (let i = 0; i < rest.length; i++) {
        const c = rest[i];
        if (c === '"') {
            if (inQ && rest[i + 1] === '"') { cur += '""'; i++; continue; }   // doubled quote inside a string
            inQ = !inQ; cur += c; continue;
        }
        if (!inQ) {
            if (c === '(' || c === '{') { depth++; cur += c; continue; }
            if (c === '}') { depth--; cur += c; continue; }
            if (c === ')') {
                if (depth > 0) { depth--; cur += c; continue; }
                const after = rest.slice(i + 1).trim();
                closed = true;
                if (after[0] === '=') filterText = after.slice(1).trim();
                else if (after !== '') return { ok: false, error: 'After the closing ) only a value filter may come, like =["abc" or =$P2="abc"' };
                break;
            }
            if (c === ',' && depth === 0) { rawSlots.push(cur); cur = ''; continue; }
            // an = here ends the subscripts and starts the value filter - unless it belongs to '= <= >= of this subscript
            if (c === '=' && depth === 0 && splitsAtEq(cur)) { filterText = rest.slice(i + 1).trim(); break; }
        }
        cur += c;
    }
    if (inQ) return { ok: false, error: QUOTE_ERR };
    if (depth > 0) return { ok: false, error: 'A { or ( is not closed' };
    rawSlots.push(cur);

    const slots: PatternSlot[] = [];
    for (let i = 0; i < rawSlots.length; i++) {
        const r = parseSlot(rawSlots[i]);
        if (!r.ok) return { ok: false, error: ordinal(i + 1) + ' subscript: ' + r.error };
        slots.push(r.slot);
    }
    return base(slots, closed);
}

// ---- in words ------------------------------------------------------------------------------------

const q = (v: string) => '"' + v + '"';

function describeRange(it: { lo: string | null; hi: string | null; loInc: boolean; hiInc: boolean }, subject: string): string {
    if (it.lo !== null && it.hi !== null && it.loInc && it.hiInc) return subject + ' from ' + it.lo + ' to ' + it.hi;
    const parts: string[] = [];
    if (it.lo !== null) parts.push((it.loInc ? '>= ' : '> ') + it.lo);
    if (it.hi !== null) parts.push((it.hiInc ? '<= ' : '< ') + it.hi);
    return subject + ' ' + parts.join(' and ');
}

function describeItem(it: Item): string {
    if (it.type === 'n') return it.value;
    if (it.type === 's') return q(it.value);
    if (it.type === 'starts') return q(it.value) + '*';
    if (it.lo !== null && it.hi !== null && it.loInc && it.hiInc) return it.lo + ' to ' + it.hi;
    const parts: string[] = [];
    if (it.lo !== null) parts.push((it.loInc ? '>= ' : '> ') + it.lo);
    if (it.hi !== null) parts.push((it.hiInc ? '<= ' : '< ') + it.hi);
    return parts.join(' and ');
}

function describeSlot(s: Exclude<PatternSlot, null>, o: string): string {
    switch (s.type) {
        case 'n': return o + ' = ' + s.value;
        case 's': return o + ' = ' + q(s.value);
        case 'neq': return o + ' is not ' + (s.num ? s.value : q(s.value));
        case 'range': return describeRange(s, o);
        case 'starts': return o + ' starts with ' + q(s.value);
        case 'contains': return o + (s.not ? " doesn't contain " : ' contains ') + q(s.value);
        case 'follows': return o + (s.not ? ' does not sort after ' : ' sorts after ') + q(s.value);
        case 'match': return o + (s.not ? " doesn't match pattern " : ' matches pattern ') + s.value;
        case 'list': return o + ' is one of ' + s.items.map(describeItem).join(', ');
    }
    return '';
}

export function describePattern(p: Pattern): string {
    return describeSubscripts(p) + (p.filter ? '  -  value: ' + describeFilter(p.filter) : '');
}

function describeSubscripts(p: Pattern): string {
    if (p.slots.length === 0) return 'Everything in the global';
    const L = p.slots.length;
    const conds: string[] = [];
    p.slots.forEach((s, i) => { if (s) conds.push(describeSlot(s, ordinal(i + 1))); });
    const cond = conds.length ? ' where ' + conds.join(' and ') : '';
    if (p.closed) return 'Level ' + L + ' only' + cond;
    if (p.slots[L - 1] === null && L > 1) return 'Everything below level ' + (L - 1) + ', not that node itself' + cond;
    return 'That node and everything below it' + cond;
}

// ---- the value filter ----------------------------------------------------------------------------

function splitsAtEq(cur: string): boolean {
    const x = cur.trim();
    return x === '' || "'<>".indexOf(x[x.length - 1]) < 0;
}

const PIECE = /^\$P(\d+)$/i;
const OPS = ["'=", '<=', '>=', "'[", "']", "'?", '=', '<', '>', '[', ']', '?'];

type FilterResult = { ok: true; filter: FilterNode } | { ok: false; error: string };

/** The text after = -> the filter tree, or the error in words (the same messages as the WB page). */
export function parseFilter(text: string): FilterResult {
    const S = text;
    let I = 0;
    let E = '';
    const ws = () => { while (S[I] === ' ' || S[I] === '\t') I++; };
    const fail = (m: string): null => { if (!E) E = m; return null; };

    function or(): FilterNode | null {
        let l = and(); if (!l) return null;
        for (;;) {
            ws();
            if (S.startsWith('||', I)) I += 2; else if (S[I] === '|') I++; else break;
            const r = and(); if (!r) return null;
            l = { t: 'or', a: l, b: r };
        }
        return l;
    }
    function and(): FilterNode | null {
        let l = not(); if (!l) return null;
        for (;;) {
            ws();
            if (S.startsWith('&&', I)) I += 2; else if (S[I] === '&') I++; else break;
            const r = not(); if (!r) return null;
            l = { t: 'and', a: l, b: r };
        }
        return l;
    }
    function not(): FilterNode | null {
        ws();
        const c = S[I], c2 = S[I + 1];
        if (c === '!' || (c === "'" && c2 !== undefined && "($!'".indexOf(c2) >= 0)) {
            I++;
            const a = not(); if (!a) return null;
            return { t: 'not', a };
        }
        if (c === '(') {
            I++;
            const a = or(); if (!a) return null;
            ws();
            if (S[I] !== ')') return fail('Missing ) - every ( needs a closing )');
            I++;
            return a;
        }
        return cond();
    }
    function cond(): FilterNode | null {
        ws();
        let p = 0, plus = false;
        if (S[I] === '+' && S.slice(I + 1, I + 3).toUpperCase() === '$P') { plus = true; I++; }
        if (S.slice(I, I + 2).toUpperCase() === '$P') {
            let j = I + 2, d = '';
            while (j < S.length && S[j] >= '0' && S[j] <= '9') d += S[j++];
            if (!(Number(d) >= 1)) return fail('$P needs a piece number, like $P3');
            p = Number(d); I = j;
        }
        // the rule: up to & | or an unmatched ) - outside quotes
        let raw = '', inQ = false, dep = 0;
        while (I < S.length) {
            const c = S[I];
            if (c === '"') inQ = !inQ;
            else if (!inQ) {
                if (c === '&' || c === '|') break;
                if (c === '(' || c === '{') dep++;
                else if (c === ')' || c === '}') { if (dep === 0) break; dep--; }
            }
            raw += c; I++;
        }
        raw = raw.trim();
        if (raw === '') return fail(p ? 'After $P' + p + ' write a condition, like $P' + p + '="abc"' : 'Write a condition, like ["abc" or $P2="abc"');
        if (p) {
            const op = OPS.find(x => raw.startsWith(x));
            if (!op) return fail('After $P' + p + ' write = \'= < <= > >= [ ] or ?  - like $P' + p + '="abc"');
            const rest = raw.slice(op.length).trim();
            const pm = PIECE.exec(rest);
            if (pm) {                                                   // two pieces:  $P3<$P4
                if (op === '?' || op === "'?") return fail("A pattern (?) can't be compared with a piece");
                const q = Number(pm[1]);
                if (q < 1) return fail('$P needs a piece number, like $P3');
                return { t: 'cmp', p, plus, op: op as CmpOp, q };
            }
            if (op === '=') {
                raw = rest;
                if (raw === '') return fail('After $P' + p + '= write a value, like $P' + p + '="abc", $P' + p + '=5 or $P' + p + '=2:5');
                // = is for a value only:  contains is $P2["abc" (no =), not is $P2'="abc"
                if ("[]?'<>=".indexOf(raw[0]) >= 0) return fail('After $P' + p + '= write a value, like $P' + p + '="abc" or $P' + p + '=2:5  -  contains: $P' + p + '["abc"  (no =)');
                // a range with a piece as an end:  $P3=$P5:$P9   $P3=0:$P9
                if (raw.indexOf(':') >= 0 && raw.toUpperCase().indexOf('$P') >= 0 && raw.split(':').length === 2) {
                    const [lo, hi] = raw.split(':').map(x => x.trim());
                    for (const x of [lo, hi]) {
                        if (x !== '' && !NUM.test(x) && !PIECE.test(x)) return fail('A range end must be a number or a piece, like $P' + p + '=$P5:$P9 or $P' + p + '=0:$P9');
                    }
                    if (lo === '' && hi === '') return fail('A range needs at least one end, like $P' + p + '=$P5:');
                    const end = (x: string): FilterEnd | null | false => {
                        if (x === '') return null;
                        const em = PIECE.exec(x);
                        if (em) return Number(em[1]) >= 1 ? { piece: Number(em[1]) } : false;
                        return { num: x };
                    };
                    const L = end(lo), H = end(hi);
                    if (L === false || H === false) return fail('$P needs a piece number, like $P3');
                    return { t: 'prange', p, plus, lo: L, hi: H };
                }
            }
        }
        // a rule - the same as for a subscript
        const r = parseSlot(raw);
        if (!r.ok) return fail((p ? '$P' + p : 'The value') + ': ' + r.error);
        if (r.slot === null) return fail('Write a condition, like ["abc" or $P2="abc"');
        return { t: 'cond', p, plus, rule: r.slot };
    }

    const root = or();
    if (root && !E) {
        ws();
        if (I < S.length) E = S[I] === ')' ? 'There is a ) without a (' : 'Unexpected text: ' + S.slice(I, I + 31);
    }
    if (E || !root) return { ok: false, error: E || 'Write a condition, like ["abc" or $P2="abc"' };
    return { ok: true, filter: root };
}

/** The pieces a filter looks at (to mark them on screen), in order. */
export function filterPieces(f: FilterNode | undefined): number[] {
    const out = new Set<number>();
    const walk = (n: FilterNode) => {
        switch (n.t) {
            case 'and': case 'or': walk(n.a); walk(n.b); return;
            case 'not': walk(n.a); return;
            case 'cond': if (n.p) out.add(n.p); return;
            case 'cmp': if (n.p) out.add(n.p); out.add(n.q); return;
            case 'prange': if (n.p) out.add(n.p); for (const e of [n.lo, n.hi]) if (e && 'piece' in e) out.add(e.piece); return;
        }
    };
    if (f) walk(f);
    return Array.from(out).sort((a, b) => a - b);
}

const OP_WORD: { [op: string]: string } = { "'=": 'is not', '[': 'contains', "'[": 'does not contain', ']': 'sorts after', "']": 'does not sort after' };

export function describeFilter(n: FilterNode): string {
    const inner = (x: FilterNode) => (x.t === 'or' ? '(' + describeFilter(x) + ')' : describeFilter(x));
    switch (n.t) {
        case 'and': return inner(n.a) + ' and ' + inner(n.b);
        case 'or': return describeFilter(n.a) + ' or ' + describeFilter(n.b);
        case 'not': return 'not (' + describeFilter(n.a) + ')';
    }
    let a = n.p ? 'piece ' + n.p : 'the value';
    if (n.plus) a = '+' + a + ' (as a number)';
    if (n.t === 'cmp') return a + ' ' + (OP_WORD[n.op] || n.op) + ' piece ' + n.q;
    if (n.t === 'prange') {
        const end = (e: FilterEnd) => ('piece' in e ? 'piece ' + e.piece : e.num);
        return a + ' is a number' + (n.lo ? ' from ' + end(n.lo) : '') + (n.hi ? ' to ' + end(n.hi) : '');
    }
    return describeSlot(n.rule, a);
}
