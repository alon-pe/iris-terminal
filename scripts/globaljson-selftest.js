// "Show as JSON" for globals: the text work (finding the global and subscript under a click, reading typed values,
// turning the nodes read from the server into JSON). No VS Code, no server.     node scripts/globaljson-selftest.js
const assert = require('assert');
const { globalSpans, globalTargetAt } = require('../out/globalRef');
const { subscriptOf, subscriptFromInput, refText, rowsToJsonText, rowsToJsonDoc, jsonValue } = require('../out/globalJson');

// --- where the click is ---
const line = ' set ^mtempTest(var,"x",2)=$g(^other(1)) ; ^inComment(1)';
const at = s => line.indexOf(s);
let t = globalTargetAt(line, at('mtempTest') + 3);
assert.deepStrictEqual([t.ref.name, t.depth], ['mtempTest', 0], 'the name: the whole global');
t = globalTargetAt(line, at('^mtempTest'));
assert.strictEqual(t.depth, 0, 'the ^ too');
t = globalTargetAt(line, at('var') + 1);
assert.deepStrictEqual([t.depth, t.ref.slots[0].text], [1, 'var'], 'the variable: first subscript');
t = globalTargetAt(line, at('"x"') + 1);
assert.strictEqual(t.depth, 2);
t = globalTargetAt(line, at('2)='));
assert.strictEqual(t.depth, 3);
t = globalTargetAt(line, at('2)=') + 1);          // the closing paren: the whole reference
assert.strictEqual(t.depth, 3);
t = globalTargetAt(line, at('^other') + 2);
assert.deepStrictEqual([t.ref.name, t.depth], ['other', 0], 'a global inside a function');
t = globalTargetAt(line, at('(1))') + 1);
assert.deepStrictEqual([t.ref.name, t.depth], ['other', 1]);
assert.strictEqual(globalTargetAt(line, at('inComment')), undefined, 'not in a comment');
assert.strictEqual(globalTargetAt(' do ^ROUTINE', 6), undefined, 'not a routine call');
assert.strictEqual(globalTargetAt(' s x=$$Tag^Rtn(1)', 12), undefined);
assert.strictEqual(globalTargetAt(' s ^||ppg(1)=2', 7), undefined, 'not a process-private global');
t = globalTargetAt('^["ACC"]mtemp(1,"a b")=5', 10);
assert.deepStrictEqual([t.ref.name, t.ref.namespace, t.depth], ['mtemp', 'ACC', 0]);
t = globalTargetAt('^mtemp(1,"a,b")=5', 11);
assert.deepStrictEqual([t.depth, t.ref.slots.map(s => s.text)], [2, ['1', '"a,b"']], 'a comma inside quotes');
t = globalTargetAt('^g(  12 , "x" )', 5);
assert.deepStrictEqual(t.ref.slots.map(s => [s.text, s.start, s.end]), [['12', 5, 7], ['"x"', 10, 13]], 'spaces trimmed');
t = globalTargetAt('^g($p(a,",",2),b)', 6);
assert.deepStrictEqual([t.depth, t.ref.slots.map(s => s.text)], [1, ['$p(a,",",2)', 'b']]);
t = globalTargetAt('USER>zw ^g(1', 11);
assert.deepStrictEqual([t.ref.name, t.depth], ['g', 1], 'not closed (typed at the prompt)');
assert.strictEqual(globalSpans('w ^a,^b(2)').length, 2);

// --- subscripts as written / as typed ---
assert.deepStrictEqual(subscriptOf('"abc"'), { t: 's', v: 'abc' });
assert.deepStrictEqual(subscriptOf('"a""b"'), { t: 's', v: 'a"b' });
assert.deepStrictEqual(subscriptOf('12'), { t: 'n', v: '12' });
assert.deepStrictEqual(subscriptOf('"12"'), { t: 'n', v: '12' }, '"12" is the subscript 12');
assert.deepStrictEqual(subscriptOf('"012"'), { t: 's', v: '012' }, '"012" is text');
assert.deepStrictEqual(subscriptOf('0.5'), { t: 'n', v: '.5' });
assert.deepStrictEqual(subscriptOf('1.50'), { t: 'n', v: '1.5' });
assert.strictEqual(subscriptOf('var'), undefined);
assert.strictEqual(subscriptOf('$p(x,"*")'), undefined);
assert.strictEqual(subscriptOf('a_1'), undefined);
assert.deepStrictEqual(subscriptFromInput('123'), { t: 'n', v: '123' });
assert.deepStrictEqual(subscriptFromInput('ABC'), { t: 's', v: 'ABC' });
assert.deepStrictEqual(subscriptFromInput('"ABC"'), { t: 's', v: 'ABC' });
assert.deepStrictEqual(subscriptFromInput('"123"'), { t: 'n', v: '123' });
assert.deepStrictEqual(subscriptFromInput('007'), { t: 's', v: '007' });
assert.deepStrictEqual(subscriptFromInput(' 5 '), { t: 'n', v: '5' });
assert.strictEqual(subscriptFromInput(''), undefined);
assert.strictEqual(subscriptFromInput('""'), undefined);
assert.strictEqual(refText('g', [{ t: 'n', v: '1' }, { t: 's', v: 'a"b' }]), '^g(1,"a""b")');
assert.strictEqual(refText('g', [], 'ACC'), '^["ACC"]g');

// --- nodes -> JSON ---
const n = v => ({ t: 'n', v }), s = v => ({ t: 's', v });
const rows = [
    { subs: [n('-1')], value: 'neg' },
    { subs: [n('1')], value: 'a' },
    { subs: [n('1'), s('x')], value: '5' },
    { subs: [n('1'), s('y'), n('1')], value: '007' },
    { subs: [n('1.5')], value: '1.50' },
    { subs: [n('2')], value: '12345678901234567890' },
    { subs: [n('10')], value: null },
    { subs: [n('10'), n('1')], value: '-.5' },
    { subs: [s('a b')], value: 'he said "hi"\nbye' },
    { subs: [s('long')], value: 'abc', valueCut: true }
];
const whole = rowsToJsonText(rows, []);
assert.strictEqual(whole, [
    '{',
    '  "-1": "neg",',
    '  "1": {',
    '    "": "a",',
    '    "x": 5,',
    '    "y": {',
    '      "1": "007"',
    '    }',
    '  },',
    '  "1.5": "1.50",',
    '  "2": "12345678901234567890",',
    '  "10": {',
    '    "1": -0.5',
    '  },',
    '  "a b": "he said \\"hi\\"\\nbye",',
    '  "long": "abc…"',
    '}'].join('\n'));
JSON.parse(whole);                                      // valid JSON
assert.deepStrictEqual(Object.keys(JSON.parse(whole)).length, 7);
assert.strictEqual(rowsToJsonText(rows, [n('1')]), '{\n  "": "a",\n  "x": 5,\n  "y": {\n    "1": "007"\n  }\n}', 'a subscript: that node and below');
assert.strictEqual(rowsToJsonText(rows, [n('1'), s('x')]), '5', 'a leaf: its value');
assert.strictEqual(rowsToJsonText(rows, [n('3')]), undefined, 'nothing there');
assert.strictEqual(rowsToJsonText(rows, [s('1')]) !== undefined, true);
// the line of each node that has nodes below (for "Open ... alone"), with its full subscripts
const docAll = rowsToJsonDoc(rows, []);
const lines = docAll.text.split('\n');
assert.deepStrictEqual(docAll.nodes.map(x => [lines[x.line].trim(), x.subs.map(q => q.v)]),
    [['"1": {', ['1']], ['"y": {', ['1', 'y']], ['"10": {', ['10']]]);
const docOne = rowsToJsonDoc(rows, [n('1')]);
assert.deepStrictEqual(docOne.nodes.map(x => [docOne.text.split('\n')[x.line].trim(), x.subs.map(q => q.v)]), [['"y": {', ['1', 'y']]], 'the top itself is not listed');
assert.strictEqual(jsonValue('5'), 5);
assert.strictEqual(jsonValue('05'), '05');
assert.strictEqual(jsonValue('1e3'), '1e3');
assert.strictEqual(jsonValue('.5'), 0.5);
assert.strictEqual(jsonValue(''), '');
console.log('ok  Show as JSON: references, subscripts, nodes to JSON (with node lines)');
