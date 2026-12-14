// Where the methods of a class are in its text: for turning an editor line into "method + offset" (breakpoints) and
// "method + offset" back into an editor line (the call stack). Pure text work (no VS Code API).
//
//   10  ClassMethod Monthly(amount As %Numeric) As %Numeric        <- sigLine
//   11  {                                                           <- braceLine
//   12      write "start", !                                        <- Monthly+1
//   13      set total = amount                                      <- Monthly+2
//   14  }                                                           <- endLine
//
// The offset counts lines after the line that opens the method's body, the way the server's zMonthly+N does.

export interface MethodRange {
    /** the name without quotes */
    name: string;
    kind: 'classmethod' | 'method';
    /** 0-based line of "ClassMethod X(" */
    sigLine: number;
    /** 0-based line whose text ends with the { that opens the body */
    braceLine: number;
    /** 0-based line of the closing } */
    endLine: number;
}

const METHOD_RE = /^(ClassMethod|Method|ClientMethod)[ \t]+(?:"((?:[^"]|"")+)"|([%A-Za-z][A-Za-z0-9]*))/i;
const MAX_SIGNATURE_LINES = 60;

export function findMethods(text: string): MethodRange[] {
    const lines = text.split(/\r?\n/);
    const out: MethodRange[] = [];
    for (let i = 0; i < lines.length; i++) {
        const m = METHOD_RE.exec(lines[i]);
        if (!m) continue;
        let brace = -1;
        for (let j = i; j < Math.min(lines.length, i + MAX_SIGNATURE_LINES); j++) {
            if (/\{\s*$/.test(lines[j])) { brace = j; break; }
            if (j > i && METHOD_RE.test(lines[j])) break;          // an abstract / bodiless member
        }
        if (brace < 0) continue;
        let end = lines.length - 1;
        for (let j = brace + 1; j < lines.length; j++) {
            if (/^\}/.test(lines[j])) { end = j; break; }
        }
        const kind = m[1].toLowerCase() === 'classmethod' ? 'classmethod' : 'method';
        out.push({ name: m[2] !== undefined ? m[2].replace(/""/g, '"') : m[3], kind, sigLine: i, braceLine: brace, endLine: end });
        i = end;
    }
    return out;
}

/** The method an editor line (1-based) is in, with its offset; undefined when the line is not inside a method body. */
export function offsetOfLine(methods: MethodRange[], line1: number): { method: string; offset: number } | undefined {
    const line0 = line1 - 1;
    for (const m of methods) {
        if (line0 > m.braceLine && line0 < m.endLine) return { method: m.name, offset: line0 - m.braceLine };
    }
    return undefined;
}

/** The editor line (1-based) of method + offset; undefined when the class has no such method. */
export function lineOfOffset(methods: MethodRange[], method: string, offset: number): number | undefined {
    const wanted = method.toLowerCase();
    const hit = methods.find(m => m.name === method) ?? methods.find(m => m.name.toLowerCase() === wanted);
    if (!hit) return undefined;
    return hit.braceLine + Math.max(0, offset) + 1;
}

/** The class a .cls text defines ("Class My.Pkg.Name ..."). */
export function classNameOf(text: string): string | undefined {
    const m = /^[ \t]*Class[ \t]+([%A-Za-z][A-Za-z0-9.%]*)/im.exec(text);
    return m ? m[1] : undefined;
}

/** The document name the server knows a file by: My.Pkg.Name.cls, WBLRCALC.mac, My.Pkg.Name.1.int. */
export function docNameOfText(text: string, fileName: string): string | undefined {
    const base = fileName.replace(/^.*[\\/]/, '');
    const ext = (/\.([A-Za-z]+)$/.exec(base)?.[1] ?? '').toLowerCase();
    if (ext === 'cls') {
        const cls = classNameOf(text);
        return cls ? cls + '.cls' : undefined;
    }
    const head = text.slice(0, 2000);
    const r = /^ROUTINE[ \t]+([%A-Za-z][A-Za-z0-9.%]*)(?:[ \t]*\[[^\]]*\bType[ \t]*=[ \t]*([A-Za-z]+))?/im.exec(head);
    if (r) {
        const type = (r[2] ?? ext ?? 'mac').toLowerCase();
        return `${r[1]}.${type === 'int' || type === 'inc' ? type : 'mac'}`;
    }
    if (ext === 'mac' || ext === 'int') return base.replace(/\.[A-Za-z]+$/, '') + '.' + ext;
    return undefined;
}
