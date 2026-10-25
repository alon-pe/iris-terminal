// Runtime error locations in terminal output, e.g.
//   <UNDEFINED>zGetData+3^My.App.Cls.1 *x
//   ERROR #5002: ObjectScript error: <DIVIDE>Calc+12^WBLRCALC
//   <NOROUTINE>+5^ABC
// The location is in the INT code that ran (a class compiles to My.App.Cls.1.int, method GetData being the label
// zGetData), so a click opens that INT exactly at label+offset. No vscode import: testable on its own.

export interface ErrorLocation {
    start: number;          // in the line, for the link
    length: number;
    error: string;          // UNDEFINED, DIVIDE, ... ('' for a bare label+offset^routine)
    label: string;          // '' = counted from the top of the routine
    offset: number;
    routine: string;        // My.App.Cls.1, WBLRCALC, %ZEN.Something.1
}

// <ERROR>label+off^routine | label+off^routine (the offset is required without an <ERROR> in front, so plain
// label^routine calls in code are not taken for error locations)
const ERR_RE = /<([A-Z][A-Z0-9 ]*)>\s*(%?[A-Za-z0-9]*)(?:\+(\d+))?\^(%?[A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z0-9]+)*)/g;
const LOC_RE = /(^|[^A-Za-z0-9%$^])(%?[A-Za-z][A-Za-z0-9]*)\+(\d+)\^(%?[A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z0-9]+)*)/g;

export function findErrorLocations(line: string): ErrorLocation[] {
    const out: ErrorLocation[] = [];
    const taken: [number, number][] = [];
    for (const m of line.matchAll(ERR_RE)) {
        const start = m.index ?? 0;
        out.push({ start, length: m[0].length, error: m[1].trim(), label: m[2] || '', offset: m[3] ? Number(m[3]) : 0, routine: m[4] });
        taken.push([start, start + m[0].length]);
    }
    for (const m of line.matchAll(LOC_RE)) {
        const start = (m.index ?? 0) + m[1].length;
        const end = (m.index ?? 0) + m[0].length;
        if (taken.some(([a, b]) => start < b && end > a)) continue;
        out.push({ start, length: end - start, error: '', label: m[2], offset: Number(m[3]), routine: m[4] });
    }
    return out.sort((a, b) => a.start - b.start);
}

/** The INT document of a routine: My.App.Cls.1 -> My.App.Cls.1.int */
export function intDocName(routine: string): string { return routine + '.int'; }

/** Document name -> path in an isfs folder (packages / dotted names become folders): My.App.Cls.1.int -> My/App/Cls/1.int */
export function docPath(docName: string): string {
    const dot = docName.lastIndexOf('.');
    return docName.slice(0, dot).replace(/\./g, '/') + docName.slice(dot);
}

/** A class's INT routine (My.App.Cls.1) -> the class (My.App.Cls), else undefined. */
export function classOfRoutine(routine: string): string | undefined {
    const m = /^(.+)\.\d+$/.exec(routine);
    return m ? m[1] : undefined;
}

/**
 * The 0-based line of label+offset in INT source as an isfs editor shows it (a first line "ROUTINE x [Type=INT]"
 * is the header, not routine line 1). Returns -1 when the label is not found.
 */
export function intLineOf(lines: string[], label: string, offset: number): number {
    const body = lines.length && /^ROUTINE\s/i.test(lines[0]) ? 1 : 0;
    if (!label) return Math.min(lines.length - 1, body + Math.max(0, offset - 1));
    const re = new RegExp('^' + label.replace(/[%]/g, '\\%') + '(?=[\\s(;]|$)');
    for (let i = body; i < lines.length; i++) {
        if (re.test(lines[i])) return Math.min(lines.length - 1, i + offset);
    }
    return -1;
}

/**
 * When the INT is not kept on the server: the class method of a zMethod label, and the line in the .cls that
 * label+offset most likely is (one INT line per source line after the method's opening brace). Approximate.
 */
export function classLineOf(lines: string[], label: string, offset: number): number {
    const method = label.replace(/^z/, '');
    const re = new RegExp('^\\s*(?:ClassMethod|Method|ClientMethod)\\s+' + method.replace(/[%]/g, '\\%') + '\\b', 'i');
    for (let i = 0; i < lines.length; i++) {
        if (!re.test(lines[i])) continue;
        let brace = i;
        while (brace < lines.length && !/\{\s*$/.test(lines[brace])) brace++;
        return Math.min(lines.length - 1, brace + Math.max(offset, 0));
    }
    return -1;
}
