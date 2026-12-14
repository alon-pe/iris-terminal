// "Show as JSON" for a global: the text work (no VS Code API), so it can be tested on its own.
//
//  - subscriptOf        a subscript as written in code: a literal ("abc", 12) is known, anything else (a variable, an
//                       expression) needs a value from the user
//  - subscriptFromInput what the user typed for such a variable: 123 -> a number, ABC or "ABC" -> text
//  - refText            ^name("a",1) for a title or a message
//  - rowsToJson         the nodes read from the server -> one JSON value for the node asked for
//
// The JSON: every subscript becomes a key, a node's value its value. A node that has a value AND nodes below it keeps
// its own value under the key "" (as the Data Inspector does with zw output):
//     ^g(1)="a", ^g(1,"x")=5, ^g(2)=7     ->   { "1": { "": "a", "x": 5 }, "2": 7 }
// Values that are numbers in ObjectScript's own form (5, -1.5, .5) become JSON numbers when JSON can hold them
// exactly; everything else stays text. A node with only a value and nothing below it is shown as that value.

import type { WatchRow, WatchSub } from './globalWatch';

export type Sub = WatchSub;      // { t: 'n' | 's', v }

/** 5, -1.5, .5, 0 - a number as ObjectScript writes it (no leading zeros, no trailing .0, no +). */
export function canonicalNumber(v: string): boolean {
    return v !== '' && v !== '-' && /^-?(?:0|[1-9]\d*)?(?:\.\d*[1-9])?$/.test(v) && v !== '-0';
}

/** A subscript written in code: a literal is known; undefined = a variable or an expression (ask for its value). */
export function subscriptOf(text: string): Sub | undefined {
    const s = text.trim();
    if (/^"(?:[^"]|"")*"$/.test(s)) {
        const v = s.slice(1, -1).replace(/""/g, '"');
        return canonicalNumber(v) ? { t: 'n', v } : { t: 's', v };        // "12" and 12 are the same subscript
    }
    if (/^[+-]?(\d+\.?\d*|\.\d+)(E[+-]?\d+)?$/i.test(s)) {
        const n = Number(s);
        if (Number.isFinite(n) && !/E/i.test(s)) {
            // ObjectScript's own form: 01 -> 1, 1.50 -> 1.5, 0.5 -> .5
            let v = String(n);
            if (/^-?0\./.test(v)) v = v.replace('0.', '.');
            return { t: 'n', v };
        }
    }
    return undefined;
}

/** The value typed for a variable subscript: "x" in quotes is the text x; otherwise a number if it is one, else text. */
export function subscriptFromInput(input: string): Sub | undefined {
    const s = input.trim() === '' ? input : input.trim();
    if (s === '') return undefined;                                   // "" is not a valid subscript
    if (/^"(?:[^"]|"")*"$/.test(s)) {
        const v = s.slice(1, -1).replace(/""/g, '"');
        if (v === '') return undefined;
        return canonicalNumber(v) ? { t: 'n', v } : { t: 's', v };
    }
    return canonicalNumber(s) ? { t: 'n', v: s } : { t: 's', v: s };
}

const subText = (s: Sub) => s.t === 'n' ? s.v : '"' + s.v.replace(/"/g, '""') + '"';

/** ^name, ^name(1,"a"), with ^["NS"] in front when a namespace is given. */
export function refText(name: string, subs: Sub[], namespace?: string): string {
    return '^' + (namespace ? '["' + namespace + '"]' : '') + name + (subs.length ? '(' + subs.map(subText).join(',') + ')' : '');
}

/** A value as JSON: a number when it is one in ObjectScript and JSON keeps it exactly; else the text. */
export function jsonValue(v: string): string | number {
    if (canonicalNumber(v)) {
        const n = Number(v);
        if (Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER && formatsBack(n, v)) return n;
    }
    return v;
}
function formatsBack(n: number, v: string): boolean {
    let s = String(n);
    if (/^-?0\./.test(s)) s = s.replace('0.', '.');
    return s === v;
}

interface Node { value?: string | number; kids?: Map<string, Node>; sub?: Sub }

/** A node that has nodes below it, and the line of the JSON text its { is on (for "Open this node" links). */
export interface JsonNodeLine { line: number; subs: Sub[] }

/**
 * rows: the nodes of the global at and below `base` (each with all its subscripts, as Global Watch reads them, in
 * $ORDER order). Returns the JSON text (indented) for the node `base` names, and the line of every node below it that
 * has nodes of its own; undefined when there is neither a value nor nodes below. The text is written here, not with
 * JSON.stringify: a JavaScript object would move keys that look like whole numbers ahead of the others (-1, 1.5 and
 * "a" after 2), and the global's own order is kept instead. cutMark is added to a value the server cut short.
 */
export function rowsToJsonDoc(rows: WatchRow[], base: Sub[], indent = 2, cutMark = '…'): { text: string; nodes: JsonNodeLine[] } | undefined {
    const root: Node = {};
    const same = (a: Sub, b: Sub) => a.v === b.v || (a.t === 'n' && b.t === 'n' && Number(a.v) === Number(b.v));
    let any = false;
    for (const r of rows) {
        if (r.subs.length < base.length || !base.every((b, i) => same(b, r.subs[i]))) continue;
        let n = root;
        for (const s of r.subs.slice(base.length)) {
            if (!n.kids) n.kids = new Map();
            let next = n.kids.get(s.v);
            if (!next) { next = { sub: s }; n.kids.set(s.v, next); }
            n = next;
        }
        if (r.value !== null && r.value !== undefined) n.value = r.valueCut ? r.value + cutMark : jsonValue(r.value);
        any = true;
    }
    if (!any) return undefined;
    const pad = (d: number) => ' '.repeat(indent * d);
    const lines: string[] = [];
    const nodes: JsonNodeLine[] = [];
    const write = (n: Node, d: number, lead: string, trail: string, path: Sub[]) => {
        if (!n.kids || n.kids.size === 0) { lines.push(lead + JSON.stringify(n.value === undefined ? null : n.value) + trail); return; }
        if (d > 0) nodes.push({ line: lines.length, subs: path });
        lines.push(lead + '{');
        const count = n.kids.size + (n.value !== undefined ? 1 : 0);
        let i = 0;
        if (n.value !== undefined) lines.push(pad(d + 1) + '"": ' + JSON.stringify(n.value) + (++i < count ? ',' : ''));
        for (const [k, c] of n.kids) {
            i++;
            write(c, d + 1, pad(d + 1) + JSON.stringify(k) + ': ', i < count ? ',' : '', path.concat([c.sub!]));
        }
        lines.push(pad(d) + '}' + trail);
    };
    write(root, 0, '', '', base);
    return { text: lines.join('\n'), nodes };
}

/** The JSON text alone (see rowsToJsonDoc). */
export function rowsToJsonText(rows: WatchRow[], base: Sub[], indent = 2, cutMark = '…'): string | undefined {
    return rowsToJsonDoc(rows, base, indent, cutMark)?.text;
}

/** How many nodes and how deep, for the status line. */
export function jsonStats(rows: WatchRow[], base: Sub[]): { nodes: number; cut: number } {
    let nodes = 0, cut = 0;
    for (const r of rows) {
        if (r.subs.length < base.length) continue;
        nodes++;
        if (r.valueCut) cut++;
    }
    return { nodes, cut };
}
