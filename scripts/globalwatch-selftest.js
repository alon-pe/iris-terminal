// Global Watch: the pattern + value filter language and the ObjectScript it becomes.
//   node scripts/globalwatch-selftest.js      (after "npm run compile")
//
// The value filter is checked twice, independently:
//   1. ref()  - the WB page's Eval / Test / ItemOK / NumEq, ported to JavaScript line by line
//   2. osEval - a small evaluator of ObjectScript expressions (strictly left to right, like ObjectScript) that runs the
//               condition filterCondition() generates
// Both must agree on every value. That catches wrong semantics and missing parentheses alike.
const assert = require('assert');
const g = require('../out/globalWatch.js');

let n = 0;
const ok = (c, m) => { assert.ok(c, m); n++; };
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); n++; };

// ---- ObjectScript value semantics ------------------------------------------------------------------
function canon(x) {                 // a JS number as ObjectScript writes it
    if (!isFinite(x)) return '0';
    let s = String(Math.round(x * 1e12) / 1e12);
    if (/e/i.test(s)) s = x.toFixed(20).replace(/0+$/, '').replace(/\.$/, '');
    if (s.startsWith('0.')) s = s.slice(1);
    if (s.startsWith('-0.')) s = '-' + s.slice(2);
    return s === '-0' ? '0' : s;
}
function num(s) {                   // ObjectScript +s
    s = String(s);
    let i = 0, neg = false;
    while (s[i] === '+' || s[i] === '-') { if (s[i] === '-') neg = !neg; i++; }
    const m = /^(\d*\.?\d*)(?:[Ee]([+-]?\d+))?/.exec(s.slice(i));
    let v = m && m[1] && m[1] !== '.' ? Number(m[1]) : 0;
    if (m && m[2] && m[1] && m[1] !== '.') v = v * Math.pow(10, Number(m[2]));
    return neg ? -v : v;
}
const isValidNum = s => /^[+-]?(\d+\.?\d*|\.\d+)([Ee][+-]?\d+)?$/.test(String(s));
const piece = (s, d, k) => String(s).split(d)[k - 1] ?? '';
const tv = b => (b ? '1' : '0');

// ObjectScript pattern match -> RegExp (counts, A C E L N P U, "literals", alternation)
function patRegex(p) {
    let i = 0;
    const codes = { A: 'a-zA-Z', N: '0-9', P: ' -\\/:-@\\[-`{-~', U: 'A-Z', L: 'a-z', C: '\\x00-\\x1f\\x7f', E: '\\s\\S' };
    function count() {
        const m = /^(\d*)(\.?)(\d*)/.exec(p.slice(i)); i += m[0].length;
        if (!m[2]) return '{' + m[1] + '}';
        return '{' + (m[1] || '0') + ',' + (m[3] || '') + '}';
    }
    function unit() {
        if (p[i] === '"') { let v = ''; i++; for (;;) { if (p[i] === '"') { if (p[i + 1] === '"') { v += '"'; i += 2; continue; } i++; break; } v += p[i++]; } return v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
        if (p[i] === '(') { i++; const alts = [seq()]; while (p[i] === ',') { i++; alts.push(seq()); } i++; return '(?:' + alts.join('|') + ')'; }
        let set = ''; while (i < p.length && /[ACELNPU]/i.test(p[i])) set += codes[p[i++].toUpperCase()];
        return '[' + set + ']';
    }
    function seq() { let r = ''; while (i < p.length && p[i] !== ',' && p[i] !== ')') { const c = count(); r += '(?:' + unit() + ')' + c; } return r; }
    return new RegExp('^' + seq() + '$');
}

// ---- 1. the reference: the WB routine's Eval, ported -------------------------------------------------
function refItem(it, s) {
    if (it.type === 'n') return isValidNum(s) && num(s) === num(it.value);
    if (it.type === 's') return s === it.value;
    if (it.type === 'starts') return s.slice(0, it.value.length) === it.value;
    if (!isValidNum(s)) return false;
    const x = num(s);
    if (it.lo !== null && (it.loInc ? x < num(it.lo) : !(x > num(it.lo)))) return false;
    if (it.hi !== null && (it.hiInc ? x > num(it.hi) : !(x < num(it.hi)))) return false;
    return true;
}
function refRule(r, s) {
    switch (r.type) {
        case 'n': case 's': case 'starts': case 'range': return refItem(r, s);
        case 'list': return r.items.some(it => refItem(it, s));
        case 'neq': return r.num ? !(isValidNum(s) && num(s) === num(r.value)) : s !== r.value;
        case 'contains': return s.includes(r.value) !== r.not;
        case 'follows': return (s > r.value) !== r.not;
        case 'match': return patRegex(r.value).test(s) !== r.not;
    }
}
function ref(f, v, d) {
    if (f.t === 'and') return ref(f.a, v, d) && ref(f.b, v, d);
    if (f.t === 'or') return ref(f.a, v, d) || ref(f.b, v, d);
    if (f.t === 'not') return !ref(f.a, v, d);
    let x = f.p ? piece(v, d, f.p) : v;
    if (f.plus) x = canon(num(x));
    if (f.t === 'prange') {
        if (!isValidNum(x)) return false;
        for (const [e, lo] of [[f.lo, true], [f.hi, false]]) {
            if (!e) continue;
            const y = 'piece' in e ? piece(v, d, e.piece) : e.num;
            if (!isValidNum(y)) return false;
            if (lo ? num(x) < num(y) : num(x) > num(y)) return false;
        }
        return true;
    }
    if (f.t === 'cmp') {
        const y = piece(v, d, f.q);
        switch (f.op) {
            case '=': return x === y; case "'=": return x !== y;
            case '<': return num(x) < num(y); case '<=': return !(num(x) > num(y));
            case '>': return num(x) > num(y); case '>=': return !(num(x) < num(y));
            case '[': return x.includes(y); case "'[": return !x.includes(y);
            case ']': return x > y; case "']": return !(x > y);
        }
    }
    return refRule(f.rule, x);
}

// ---- 2. ObjectScript expressions, evaluated strictly left to right ------------------------------------
function osEval(code, vars) {
    let i = 0;
    const peek = s => code.startsWith(s, i);
    function str() { let v = ''; i++; for (;;) { if (i >= code.length) throw new Error('open string'); if (code[i] === '"') { if (code[i + 1] === '"') { v += '"'; i += 2; continue; } i++; return v; } v += code[i++]; } }
    function args() { const a = []; if (code[i] !== '(') throw new Error('( expected at ' + i); i++; for (;;) { a.push(expr()); if (code[i] === ',') { i++; continue; } if (code[i] === ')') { i++; return a; } throw new Error(', or ) expected at ' + i + ': ' + code.slice(i, i + 20)); } }
    function term() {
        const c = code[i];
        if (c === '"') return str();
        if (c === '(') { i++; const v = expr(); if (code[i] !== ')') throw new Error(') expected at ' + i); i++; return v; }
        if (c === '+') { i++; return canon(num(term())); }
        if (c === '-') { i++; return canon(-num(term())); }
        if (c === "'") { i++; return tv(num(term()) === 0); }
        if (c === '$') {
            const m = /^\$([a-z]+)/i.exec(code.slice(i)); i += m[0].length;
            const a = args(), f = m[1].toLowerCase();
            if (f === 'p') return piece(a[0], a[1], num(a[2]));
            if (f === 'isvalidnum') return tv(isValidNum(a[0]));
            if (f === 'e') return a[0].slice(num(a[1]) - 1, num(a[2]));
            if (f === 'l') return String(a[0].length);
            throw new Error('function ' + f);
        }
        const nm = /^\d*\.?\d+/.exec(code.slice(i));
        if (nm) { i += nm[0].length; return canon(Number(nm[0])); }
        const vm = /^[a-z][a-z0-9]*/i.exec(code.slice(i));
        if (vm) { i += vm[0].length; if (!(vm[0] in vars)) throw new Error('undefined ' + vm[0]); return vars[vm[0]]; }
        throw new Error('term expected at ' + i + ': ' + code.slice(i, i + 20));
    }
    function pattern() {        // the text of a ?pattern: counts, codes, "literals", (alternatives)
        const s = i; let depth = 0;
        while (i < code.length) {
            const c = code[i];
            if (c === '"') { str(); continue; }
            if (c === '(') { depth++; i++; continue; }
            if (c === ')') { if (depth === 0) break; depth--; i++; continue; }
            if (c === ',' && depth === 0) break;
            if (!/[0-9.,ACELNPU]/i.test(c)) break;
            i++;
        }
        return code.slice(s, i);
    }
    function expr() {
        let v = term();
        for (;;) {
            let not = false;
            if (code[i] === "'" && /['=<>\[\]?]/.test(code[i + 1] || '') && code[i + 1] !== "'") { not = true; i++; }
            let op = null;
            for (const o of ['&&', '||', '=', '<', '>', '[', ']', '?', '_']) if (peek(o)) { op = o; break; }
            if (!op) { if (not) throw new Error("' without operator"); return v; }
            i += op.length;
            let r;
            if (op === '&&') { if (num(v) === 0) { skipTerm(); r = '0'; } else r = tv(num(term()) !== 0); v = r; continue; }
            if (op === '||') { if (num(v) !== 0) { skipTerm(); r = '1'; } else r = tv(num(term()) !== 0); v = r; continue; }
            if (op === '?') { const p = pattern(); r = patRegex(p).test(v); }
            else {
                const w = term();
                if (op === '=') r = v === w; else if (op === '<') r = num(v) < num(w); else if (op === '>') r = num(v) > num(w);
                else if (op === '[') r = v.includes(w); else if (op === ']') r = v > w; else if (op === '_') { v = v + w; continue; }
            }
            v = tv(not ? !r : r);
        }
    }
    function skipTerm() { term(); }     // short-circuit: the right side is still a term to step over
    const v = expr();
    if (i !== code.length) throw new Error('unparsed: ' + code.slice(i));
    return v;
}
// sanity of the evaluator itself: no precedence in ObjectScript
eq(osEval('2_3=23', {}), '1', 'left to right');
eq(osEval('(2=2)&&(3>1)', {}), '1');
eq(osEval('"5"=5', {}), '1');
eq(osEval('"05"=5', {}), '0');
eq(osEval('(+"05")=5', {}), '1');
eq(osEval('$isvalidnum("05")', {}), '1');
eq(osEval('"abc"?3A', {}), '1');
eq(osEval('"ab1"\'?3A', {}), '1');
eq(osEval('"10"<"9"', {}), '0');

// ---- the parser: what the WB page accepts and how it says it ------------------------------------------
const P = t => g.parsePattern(t);
const D = t => { const r = P(t); return r.ok ? g.describePattern(r.pattern) : 'ERR ' + r.error; };
eq(D('^mtemp(,400)=["abc"'), 'Level 2 only where 2nd = 400  -  value: the value contains "abc"');
eq(D('^LRTAB(69,300:400)=$P1="B"'), 'Level 2 only where 1st = 69 and 2nd from 300 to 400  -  value: piece 1 = "B"');
eq(D('^LRTAB(69,300:400)=["A"'), 'Level 2 only where 1st = 69 and 2nd from 300 to 400  -  value: the value contains "A"');
eq(D('^g=$P2={"",0}'), 'Everything in the global  -  value: piece 2 is one of "", 0');
eq(D('^g(1,=$P3=$P5:$P9'), 'Everything below level 1, not that node itself where 1st = 1  -  value: piece 3 is a number from piece 5 to piece 9');
eq(D('^g(1=$P3=0:$P9'), 'That node and everything below it where 1st = 1  -  value: piece 3 is a number from 0 to piece 9');
eq(D('^g=($P3<$P4)&&($P5=2)'), 'Everything in the global  -  value: piece 3 < piece 4 and piece 5 = 2');
eq(D('^g=($P3<$P4)&&($P5=2||$P5=3)'), 'Everything in the global  -  value: piece 3 < piece 4 and (piece 5 = 2 or piece 5 = 3)');
eq(D('^g=+$P4=0'), 'Everything in the global  -  value: +piece 4 (as a number) = 0');
eq(D("^g=!$P1=1"), 'Everything in the global  -  value: not (piece 1 = 1)');
eq(D("^g='($P1=1)"), 'Everything in the global  -  value: not (piece 1 = 1)');
eq(D("^g=$P4'=\"\""), 'Everything in the global  -  value: piece 4 is not ""');
eq(D('^g=$P2]"M"'), 'Everything in the global  -  value: piece 2 sorts after "M"');
eq(D('^g=$P2?3N'), 'Everything in the global  -  value: piece 2 matches pattern 3N');
eq(D('^g=$P1>100'), 'Everything in the global  -  value: piece 1 > 100');
eq(D('^g=$P1<=100'), 'Everything in the global  -  value: piece 1 <= 100');
eq(D("^g=$P1'[$P2"), 'Everything in the global  -  value: piece 1 does not contain piece 2');
eq(D('^g(1,">=5")'), 'Level 2 only where 1st = 1 and 2nd = ">=5"', 'an = inside quotes is part of the subscript');
eq(D("^g(1,'=5)"), 'Level 2 only where 1st = 1 and 2nd is not 5', "'= stays a subscript rule");
eq(D('^g(1,>=5)'), 'Level 2 only where 1st = 1 and 2nd >= 5');
eq(D('^g(1,<=5)=5'), 'Level 2 only where 1st = 1 and 2nd <= 5  -  value: the value = 5');
eq(D('^g(1,{"a=b"})=1'), 'Level 2 only where 1st = 1 and 2nd is one of "a=b"  -  value: the value = 1');
eq(D('^g ="x"'), 'Everything in the global  -  value: the value = "x"');
eq(D('^g(1)=$P2="a|b"||$P2="c&d"'), 'Level 1 only where 1st = 1  -  value: piece 2 = "a|b" or piece 2 = "c&d"', '& | inside quotes');
// errors
eq(D('^g(1)='), 'ERR Write a condition after =, like =["abc" or =$P2="abc"');
eq(D('^g='), 'ERR Write a condition after =, like =["abc" or =$P2="abc"');
eq(D('^g(1) x'), 'ERR After the closing ) only a value filter may come, like =["abc" or =$P2="abc"');
eq(D('^g=$P2=["x"'), 'ERR Value filter: After $P2= write a value, like $P2="abc" or $P2=2:5  -  contains: $P2["abc"  (no =)');
eq(D('^g=($P1=1'), 'ERR Value filter: Missing ) - every ( needs a closing )');
eq(D('^g=$P1=1)'), 'ERR Value filter: There is a ) without a (');
eq(D('^g=$P'), 'ERR Value filter: $P needs a piece number, like $P3');
eq(D('^g=$P0=1'), 'ERR Value filter: $P needs a piece number, like $P3');
eq(D('^g=$P2'), 'ERR Value filter: After $P2 write a condition, like $P2="abc"');
eq(D('^g=$P2 abc'), "ERR Value filter: After $P2 write = '= < <= > >= [ ] or ?  - like $P2=\"abc\"");
eq(D('^g=$P2?$P3'), "ERR Value filter: A pattern (?) can't be compared with a piece");
eq(D('^g=$P2=$P3:x'), 'ERR Value filter: A range end must be a number or a piece, like $P2=$P5:$P9 or $P2=0:$P9');
eq(D('^g=$P2=abc'), 'ERR Value filter: $P2: abc must be "text" or a number');
eq(D('^g=abc'), 'ERR Value filter: The value: abc must be "text" or a number');
eq(D('^g=$P1=1 &&'), 'ERR Value filter: Write a condition, like ["abc" or $P2="abc"');
eq(D('^g=$P1?3Z'), 'ERR Value filter: $P1: The pattern may only use counts, the codes A C E L N P U, "text" and ( ) , - got Z');
eq(g.filterPieces(P('^g=($P3<$P4)&&($P5=$P9:$P1)').pattern.filter), [1, 3, 4, 5, 9]);
eq(g.filterPieces(P('^g=["x"').pattern.filter), []);
ok(P('^g(1,2)').ok && !P('^g(1,2)').pattern.filter, 'no filter without =');

// ---- semantics: the generated ObjectScript == the WB reference ---------------------------------------
const filters = [
    '["abc"', '"abc"', '5', '2:5', '>100', '"ab"*', "'=\"\"", '?3N', '{"A","B"}', "'[\"b\"", ']"M"', "']\"M\"", "'=5", '<=-1.5', '{5,"x"*,10:20}',
    '$P2="abc"', '$P2=5', '$P2={"",0}', '$P2["abc"', "$P2'[\"abc\"", '$P3=2:5', '$P3=$P5:$P9', '$P3=0:$P9', '$P3=$P5:', '$P1>100',
    '$P1<100', '$P1<=100', '$P1>=100', "$P4'=\"\"", '$P2]"M"', '$P2?3N', "$P2'?1A.N", '$P3<$P4', '$P3<=$P4', '$P3>$P4', '$P3>=$P4',
    '$P1=$P6', "$P1'=$P6", '$P1[$P2', "$P1'[$P2", '$P1]$P2', "$P1']$P2", '+$P4=0', '+$P4>2', '+$P1=$P2', '+$P1=1:3',
    '($P3<$P4)&&($P5=2)', '($P3<$P4)&($P5=2)', '$P1="a"||$P2="b"', '$P1="a"|$P2="b"', '!($P1="a")', "'($P1=\"a\")", '!$P1="a"',
    '$P1="a"&&$P2="b"||$P3="c"', '$P1="a"||$P2="b"&&$P3="c"', '!(!$P1=1&&$P2=2)||($P3?1.N&&+$P4>0)', '$P2=-3', '$P2=0.5', '$P2=05',
    '$P1?1(1"a",1"b").N'
];
const values = [
    '', 'abc', 'xabcx', 'A', 'B', 'AB', '5', '05', '5.0', '+5', '-5', '3', '2', '2.5', '6', '100', '101', '99', 'M', 'N', 'L',
    '123', '12a', 'a1', 'b22', '.5', '0.5', '-3', '-1.5', '-2', 'x*y', '1E2', ' 5',
    'B*3*4*5*2*B', 'a*abc*2*7*1*3*x*y*9', '200*1*3*1*2*200', 'M*N*a*b*c', '0*0*0*0', '**', '*abc', 'abc*', 'a*b*c*0*2',
    '1*2*5*4*2*1*0*0*9', '10*9*10*2*3*1', 'Z*a*3*', 'b*bb*1*-1*3*2', 'x*5*3*1*2*7*8*9*4', '7*abc*1*0', '150*abc*3*4*2*150',
    '50*M*2*2', 'a**3*3*2*a', '5.0*05*4.5*4*1*5'
];
let checked = 0;
for (const ft of filters) {
    const r = P('^g=' + ft);
    if (!r.ok) throw new Error(ft + ': ' + r.error);
    const code = g.filterCondition(r.pattern.filter, '"*"');
    ok(!/[^\x20-\x7e]/.test(code), 'plain text code');
    for (const v of values) {
        const want = ref(r.pattern.filter, v, '*');
        let got;
        try { got = osEval(code, { zwv: v }); } catch (e) { throw new Error(ft + ' -> ' + code + ': ' + e.message); }
        assert.strictEqual(got, tv(want), `filter ${ft} on "${v}": ObjectScript ${got} but WB ${tv(want)}\n  ${code}`);
        checked++; n++;
    }
}
// a couple of answers fixed by hand (from the WB help text)
const pass = (ft, v) => ref(P('^g=' + ft).pattern.filter, v, '*');
ok(pass('$P2=5', 'x*05') && pass('$P2=5', 'x*5.0') && !pass('$P2=5', 'x*5a'), '$P2=5 also matches 05 and 5.0');
ok(pass('$P2={"",0}', 'x*') && pass('$P2={"",0}', 'x*0') && !pass('$P2={"",0}', 'x*1'), 'empty or 0');
ok(pass('+$P4=0', 'a*b*c*abc') && pass('+$P4=0', 'a*b*c*') && !pass('+$P4=0', 'a*b*c*1'), '+ makes text 0');
ok(pass('$P3=$P5:$P9', 'a*b*5*x*1*x*x*x*9') && !pass('$P3=$P5:$P9', 'a*b*10*x*1*x*x*x*9') && !pass('$P3=$P5:$P9', 'a*b*5*x*q*x*x*x*9'), 'piece range');

// ---- the program ----------------------------------------------------------------------------------
function balanced(prog) {
    let d = 0, inQ = false;
    for (let i = 0; i < prog.length; i++) {
        const c = prog[i];
        if (c === '"') { inQ = !inQ; continue; }
        if (inQ) continue;
        if (c === '{') d++; else if (c === '}') { d--; if (d < 0) return false; }
    }
    return d === 0 && !inQ;
}
const opts = { id: 7, limit: 1000, valueLimit: 20000, namespace: 'USER', currentNamespace: 'USER', delim: '*' };
for (const t of ['^g', '^g=["a"', '^g(1)', '^g(1)=$P2=5', '^g(1,', '^g(1,=$P1>2&&$P2="x"', '^g(2:5,,["out"=["v"', '^g({1,2},"a"*)=+$P1=0', '^g(,?3N)=$P1=$P2:$P3']) {
    const pr = g.buildQueryProgram(P(t).pattern, opts);
    ok(balanced(pr), 'braces and quotes balance: ' + t);
    ok(pr.includes('s zwq=0,zwt=0,zwy=0,zwz=0,zwh=0'), 'counters start at 0');
    ok(/zwh>800000 \{ s zwt=3 \}/.test(pr), 'character limit');
    if (t.includes('=')) {
        ok(pr.includes('zwz>500000 { s zwt=4 }'), 'value-check limit: ' + t);
        ok(!pr.includes('s zwo=zwo_"|G"'), 'a filter returns only nodes with a value: ' + t);
    } else {
        ok(!pr.includes('zwz>'), 'no value checks without a filter');
        ok(pr.includes('s zwo=zwo_"|G"'), 'levels without a value are listed');
    }
    ok(pr.includes('$e(zwv,1,20000)') && pr.includes('"\\T"_zwl_";"'), 'values cut at 20000 with their length');
    const lines = g.programToLines(pr);
    ok(lines.every(l => l.length < 260), 'short typed lines');
}
assert.throws(() => g.buildQueryProgram(P('^g=$P2=5').pattern, { ...opts, delim: '' }), /delimiter/);
ok(!!g.buildQueryProgram(P('^g=["x"').pattern, { ...opts, delim: '' }), 'no $P: no delimiter needed');
ok(g.buildQueryProgram(P('^g=$P2=5').pattern, { ...opts, delim: '"' }).includes('$p(zwv,"""",2)'), 'a quote delimiter is quoted');
ok(g.buildQueryProgram(P('^g').pattern, { ...opts, limit: 5000, valueLimit: 99 }).includes('i zwq>5000 '), 'the node limit is used');

// ---- reading the answer back -------------------------------------------------------------------------
const pay = (body, end) => '@R|n1|Vabc@R|n2|sx|Vabc\\T25000;@R|n3|G@R|n4|Vx\\5C;T9;' + body + '@@WS7E|1|' + end;
let res = g.parseQueryOutput(pay('', '0'), 7, 'utf8');
eq(res.rows.map(r => [r.value, !!r.valueCut, r.valueLength]), [['abc', false, undefined], ['abc', true, 25000], [null, false, undefined], ['x\\T9;', false, undefined]]);
eq([res.stop, res.truncated, !!res.scanLimit], [0, false, false]);
res = g.parseQueryOutput(pay('', '1'), 7, 'utf8'); eq([res.stop, res.truncated, !!res.scanLimit], [1, true, false]);
res = g.parseQueryOutput(pay('', '2'), 7, 'utf8'); eq([res.stop, res.truncated, !!res.scanLimit], [2, false, true]);
res = g.parseQueryOutput(pay('', '3'), 7, 'utf8'); eq([res.stop, res.truncated, !!res.scanLimit], [3, true, false]);
res = g.parseQueryOutput(pay('', '4'), 7, 'utf8'); eq([res.stop, res.truncated, !!res.scanLimit], [4, false, true]);

console.log('globalwatch-selftest: ' + n + ' checks passed (' + filters.length + ' filters x ' + values.length + ' values = ' + checked + ' ObjectScript evaluations)');
