// Runs the debug adapter (out/debug/irisDebugSession.js) against a simulated debug server, without VS Code.
// It checks the adapter's own logic - framing, breakpoints, the call stack, setting values, Debug Console commands,
// the stop on <UNDEFINED> - NOT how a real IRIS / Cache server behaves.     node scripts/debug-selftest.js
const assert = require('assert');
const http = require('http');
const { WebSocketServer } = require('ws');
const { IrisDebugSession, routinePlace } = require('../out/debug/irisDebugSession');
const { parseConsoleLine, undefinedNameIn, zwValue } = require('../out/debug/consoleCommands');
const { findMethods, offsetOfLine, lineOfOffset, docNameOfText } = require('../out/debug/classMap');
const { atelierLogin, debugSocketUrl } = require('../out/debug/webLogin');

const CLASS_TEXT = [
    'Class Loan.Calc Extends %RegisteredObject',
    '{',
    '',
    'ClassMethod Monthly(amount As %Numeric, months As %Integer) As %Numeric',
    '{',
    '    write "Monthly: start", !',
    '    set total = amount',
    '    if months > 12 { set total = amount + (amount * rate / 100) }',
    '    set pay = total / months',
    '    quit pay',
    '}',
    '',
    '}'
].join('\n');

const xmlEscape = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** A stand-in for the server's debugger. setMode: how it treats the value of property_set. */
function fakeServer(setMode) {
    const state = { vars: { amount: '25000', months: '36', total: '25000' }, publics: {}, runs: 0, sent: [], breakpoints: [], target: '' };
    const server = http.createServer((req, res) => {
        if (req.url.startsWith('/api/atelier/')) {
            if (req.headers.authorization !== 'Basic ' + Buffer.from('dev:secret').toString('base64')) { res.writeHead(401); res.end(); return; }
            res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': ['CSPSESSIONID-SP=abc123; path=/; HttpOnly'] });
            res.end(JSON.stringify({ result: { content: { version: 'IRIS for Test 2024.1', api: 7, namespaces: ['USER', '%SYS'] } } }));
            return;
        }
        res.writeHead(404); res.end();
    });
    const wss = new WebSocketServer({ server, path: '/api/atelier/v7/%25SYS/debug' });

    // a local array with no value of its own (like grid in WBLRSHOWFF), for zw
    state.arr = { 'grid("keyGrid")': 'K1', 'grid("keyGrid","Keys")': '$P(DATA,S,1)', 'grid("keyGrid","KeyMust")': 7, 'grid("TofesFields","fieldName")': 'KEY' };
    const resolve = ref => {
        const m = /^(\w+)(?:\((.*)\))?$/.exec(ref.trim());
        if (!m) return ref;
        if (!m[2]) return m[1];
        const subs = m[2].split(',').map(x => x.trim()).map(x => /^".*"$|^-?\d/.test(x) ? x : `"${state.vars[x]}"`);
        return `${m[1]}(${subs.join(',')})`;
    };
    const order = () => Object.keys(state.arr).sort();
    const evaluate = expr => {
        const e = expr.trim();
        let m;
        if ((m = /^\$DATA\((.+)\)$/i.exec(e))) {
            const r = resolve(m[1]); const kids = r.includes('(') ? r.slice(0, -1) + ',' : r + '(';
            const own = r in state.arr || state.vars[r] !== undefined || state.publics[r] !== undefined;
            return String((own ? 1 : 0) + (Object.keys(state.arr).some(k => k.startsWith(kids)) ? 10 : 0));
        }
        if ((m = /^\$NAME\((.+)\)$/i.exec(e))) return resolve(m[1]);
        if ((m = /^\$QUERY\((.+)\)$/i.exec(e))) { const r = resolve(m[1]); return order().find(k => k > r && k !== r) ?? ''; }
        if (e in state.arr) return String(state.arr[e]);
        if (/^"(?:[^"]|"")*"$/.test(e)) return e.slice(1, -1).replace(/""/g, '"');
        if (/^-?\d+(\.\d+)?$/.test(e)) return String(Number(e));
        if ((m = /^\$XECUTE\("((?:[^"]|"")*)"\)$/i.exec(e))) {
            const code = m[1].replace(/""/g, '"').replace(/\s+quit 1$/, '');
            const zw = /^zwrite\s+(.+)$/i.exec(code);
            if (zw) {
                const r = resolve(zw[1]);
                const fmt = v => /^-?\d+(\.\d+)?$/.test(String(v)) ? String(v) : '"' + String(v).replace(/"/g, '""') + '"';
                const out = [];
                if (state.publics[r] !== undefined) out.push(`${r}=${fmt(state.publics[r])}`);
                const kids = r.includes('(') ? r.slice(0, -1) + ',' : r + '(';
                for (const key of order()) if (key === r || key.startsWith(kids)) out.push(`${key}=${fmt(state.arr[key])}`);
                if (out.length) state.stdout(out.join('\r\n') + '\r\n');
                return '1';
            }
            const k = /^(?:k|kill)\s+(\w+)$/i.exec(code);
            if (k) { delete state.publics[k[1]]; return '1'; }      // like a procedure block: only public variables
            const s = /^(?:s|set)\s+(\^?\w+)=(.+)$/i.exec(code);
            if (s) { state.publics[s[1]] = evaluate(s[2]); return '1'; }
            return '<SYNTAX>';
        }
        if ((m = /^\$i\((\w+)\)$/i.exec(e))) { state.counter = (state.counter ?? 0) + 1; return String(state.counter); }   // a side effect
        if ((m = /^(\w+)\*(\d+)$/.exec(e))) return state.vars[m[1]] === undefined ? '<UNDEFINED>' : String(Number(state.vars[m[1]]) * Number(m[2]));
        if (/^[%A-Za-z][A-Za-z0-9]*$/.test(e)) return state.vars[e] ?? state.publics[e] ?? '<UNDEFINED>';
        return '<SYNTAX>';
    };

    wss.on('connection', (ws, req) => {
        state.cookie = req.headers.cookie;
        const send = xml => { const b = Buffer.from(xml).toString('base64'); ws.send(`${b.length}|${b}`); };
        state.stdout = text => send(`<stream type="stdout">${Buffer.from(text).toString('base64')}</stream>`);
        send('<init fileuri="" language="ObjectScript" protocol_version="1.0" idekey="test"><engine version="1.0"/></init>');
        ws.on('message', raw => {
            for (const line of raw.toString().split('\n').filter(Boolean)) {
                state.sent.push(line);
                const [head, data64] = line.split(' -- ');
                const parts = head.split(' ');
                const name = parts[0];
                const arg = flag => { const i = parts.indexOf(flag); return i < 0 ? undefined : parts[i + 1]; };
                const id = arg('-i');
                const data = data64 ? Buffer.from(data64, 'base64').toString() : '';
                const ok = (attrs = '', body = '') => send(`<response command="${name}" transaction_id="${id}"${attrs}>${body}</response>`);
                const prop = (n, v) => `<property name="${xmlEscape(n)}" fullname="${xmlEscape(n)}" type="string" children="0">${xmlEscape(v)}</property>`;
                switch (name) {
                    case 'feature_set':
                        if (arg('-n') === 'debug_target') state.target = Buffer.from(arg('-v_base64'), 'base64').toString();
                        ok(` feature="${arg('-n')}" success="1"`); break;
                    case 'breakpoint_list': ok(); break;
                    case 'breakpoint_set': state.breakpoints.push(head); ok(` id="${state.breakpoints.length}" state="enabled"`); break;
                    case 'run':
                        state.runs++;
                        if (state.runs === 1) { ok(' status="break" reason="ok"'); break; }
                        if (state.vars.rate === undefined) {
                            ok(' status="break" reason="error"', `<message exception="&lt;UNDEFINED&gt;">${xmlEscape('<UNDEFINED>zMonthly+3^Loan.Calc.1 *rate')}</message>`);
                            break;
                        }
                        send(`<stream type="stdout">${Buffer.from('pay=725.69\r\n').toString('base64')}</stream>`);
                        ok(' status="stopped" reason="ok"'); break;
                    case 'detach': ok(' status="stopped" reason="ok"'); break;
                    case 'stack_get':
                        ok('', '<stack level="0" type="file" filename="dbgp://|USER|Loan.Calc.cls" lineno="8" method="Monthly" methodoffset="3" cmdbegin="8:4" cmdend="8:0"/>'
                            + '<stack level="1" type="file" filename="dbgp://|USER|Loan.App.1.int" lineno="12" method="zRun" methodoffset="5"/>');
                        break;
                    case 'context_names': ok('', '<context name="Private" id="0"/><context name="Public" id="1"/><context name="Class" id="2"/>'); break;
                    case 'context_get': {
                        const src = arg('-c') === '0' ? state.vars : arg('-c') === '1' ? state.publics : {};
                        ok('', Object.keys(src).map(n => prop(n, src[n])).join('')); break;
                    }
                    case 'eval': ok('', `<property type="string" children="0">${xmlEscape(evaluate(data))}</property>`); break;
                    case 'property_set': {
                        const target = arg('-n');
                        // ignoreSet: like the user's server, which says "success" and leaves the variable as it was
                        if (!state.ignoreSet) state.vars[target] = setMode === 'expression' ? evaluate(data) : data;
                        ok(' success="1"'); break;
                    }
                    default: send(`<response command="${name}" transaction_id="${id}"><error code="4">unimplemented ${name}</error></response>`);
                }
            }
        });
    });
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ state, port: server.address().port, close: () => { wss.close(); server.close(); } })));
}

/** Drives the adapter the way VS Code does. */
function client(session) {
    let seq = 1;
    const waiting = new Map();
    const events = [];
    const eventWaiters = [];
    session.onDidSendMessage(msg => {
        if (msg.type === 'response') { const w = waiting.get(msg.request_seq); if (w) { waiting.delete(msg.request_seq); w(msg); } }
        else if (msg.type === 'event') {
            events.push(msg);
            for (let i = eventWaiters.length - 1; i >= 0; i--) if (eventWaiters[i].name === msg.event) { eventWaiters[i].resolve(msg); eventWaiters.splice(i, 1); }
        }
    });
    return {
        events,
        request(command, args) {
            return new Promise(resolve => { const s = seq++; waiting.set(s, resolve); session.handleMessage({ seq: s, type: 'request', command, arguments: args }); });
        },
        event(name, ms = 3000) {
            return new Promise((resolve, reject) => {
                const t = setTimeout(() => reject(new Error('no ' + name + ' event')), ms);
                eventWaiters.push({ name, resolve: m => { clearTimeout(t); resolve(m); } });
            });
        }
    };
}

async function full(setMode, ownNotice = false) {
    const srv = await fakeServer(setMode);
    const web = { scheme: 'http', host: '127.0.0.1', port: srv.port, pathPrefix: '' };
    const login = await atelierLogin(web, 'dev', 'secret', { rejectUnauthorized: false, timeoutMs: 3000 });
    const hostCalls = { stopped: [], ended: [], log: [] };
    const host = {
        log: t => hostCalls.log.push(t), traceOn: () => true,
        docForSource: async () => ({ docName: 'Loan.Calc.cls', namespace: 'USER', text: CLASS_TEXT }),
        sourceForDoc: async doc => doc === 'Loan.Calc.cls' ? { path: '/ws/Loan/Calc.cls', text: CLASS_TEXT } : { text: '' },
        showsErrorItself: () => ownNotice, stoppedOnError: t => hostCalls.stopped.push(t), endedWithError: t => hostCalls.ended.push(t), resumed: () => { hostCalls.resumed = (hostCalls.resumed || 0) + 1; }
    };
    const session = new IrisDebugSession({
        url: debugSocketUrl(web, login.apiVersion), cookie: login.cookie, rejectUnauthorized: false, namespace: 'USER',
        stepGranularity: 'command', connectTimeoutMs: 3000
    }, host);
    const c = client(session);
    const body = async (command, args) => { const r = await c.request(command, args); assert.ok(r.success, `${command}: ${r.message}`); return r.body; };
    const bad = await atelierLogin(web, 'dev', 'wrong', { rejectUnauthorized: false, timeoutMs: 3000 });
    assert.strictEqual(bad.status, 401);
    assert.strictEqual(login.apiVersion, 7);
    assert.strictEqual(login.cookie, 'CSPSESSIONID-SP=abc123');
    const caps = await body('initialize', { adapterID: 'iris-terminal', pathFormat: 'path', linesStartAt1: true, columnsStartAt1: true });
    assert.ok(caps.supportsSetExpression && caps.supportsSetVariable);
    assert.strictEqual(srv.state.cookie, 'CSPSESSIONID-SP=abc123');
    const launched = c.request('launch', { program: '##class(Loan.Calc).Monthly(25000,36)' });
    const bps = await body('setBreakpoints', { source: { path: '/ws/Loan/Calc.cls' }, breakpoints: [{ line: 8 }, { line: 2 }] });
    assert.ok((await launched).success);
    assert.strictEqual(srv.state.target, 'USER:##class(Loan.Calc).Monthly(25000,36)');
    assert.deepStrictEqual(bps.breakpoints.map(b => b.verified), [true, false]);
    assert.ok(/-m Monthly -n 3\b/.test(srv.state.breakpoints[0]), srv.state.breakpoints[0]);
    const stopped1 = c.event('stopped');
    await body('configurationDone');
    assert.strictEqual((await stopped1).body.reason, 'breakpoint');
    const stack = await body('stackTrace', { threadId: 1 });
    assert.strictEqual(stack.stackFrames[0].line, 8);
    assert.strictEqual(stack.stackFrames[0].name, 'Monthly+3^Loan.Calc');
    assert.strictEqual(stack.stackFrames[0].source.path, '/ws/Loan/Calc.cls');
    assert.strictEqual(stack.stackFrames[1].source.presentationHint, 'deemphasize');
    const frameId = stack.stackFrames[0].id;
    const firstScopes = await body('scopes', { frameId });
    assert.deepStrictEqual(firstScopes.scopes.map(s => s.name), ['Private', 'Public', 'Class']);
    const firstVars = await body('variables', { variablesReference: firstScopes.scopes[0].variablesReference });
    assert.deepStrictEqual(firstVars.variables.map(v => `${v.name}=${v.value}`), ['amount=25000', 'months=36', 'total=25000']);
    assert.strictEqual((await c.request('evaluate', { expression: '$increment(x)', context: 'hover', frameId })).success, false);
    const repl = async line => { const r = await c.request('evaluate', { expression: line, context: 'repl', frameId }); return r.success ? r.body.result : 'ERROR ' + r.message; };

    assert.strictEqual(await repl('set A="123"'), 'A=123');      // a numeric string is a number in ObjectScript
    assert.strictEqual(srv.state.vars.A, '123', 'the string must be stored without its quotes');
    assert.strictEqual(await repl('w A'), '123');
    assert.strictEqual(await repl('w "x=",A,!,amount'), 'x=123\n25000');
    assert.strictEqual(await repl('set A="45 6",B=7'), 'A="45 6"\nB=7');
    assert.strictEqual(srv.state.vars.A, '45 6');
    assert.strictEqual(await repl('A'), '"45 6"');
    assert.strictEqual(await repl('w rate'), 'ERROR <UNDEFINED> *rate');
    assert.strictEqual(await repl('set C=amount*2'), 'C=50000');
    assert.strictEqual(await repl('zw'), 'amount=25000\nmonths=36\ntotal=25000\nA="45 6"\nB=7\nC=50000');
    // zw NAME runs the real zwrite: its own output, as the program's; something undefined prints nothing (as in Caché)
    // B is private to the method here (Set Value made it): read node by node; rate is undefined: nothing
    assert.strictEqual(await repl('zw B,rate'), 'B=7');
    // a public variable: the real zwrite, its output as the program's
    srv.state.publics.P = 'x"y';
    const outBefore = c.events.filter(e => e.event === 'output').length;
    assert.strictEqual(await repl('zw P'), '');
    await new Promise(r => setTimeout(r, 100));
    const zwOut = c.events.filter(e => e.event === 'output').slice(outBefore).map(e => e.body.output).join('');
    assert.strictEqual(zwOut, 'P="x""y"\r\n', JSON.stringify(zwOut));
    delete srv.state.publics.P;
    assert.ok((await repl('halt')).startsWith('ERROR HALT would end'));
    assert.ok((await repl('kill A')).includes('A still has a value'), 'a private variable survives a kill through $XECUTE');
    assert.ok(srv.state.sent.some(l => l.startsWith('eval') && Buffer.from(l.split(' -- ')[1], 'base64').toString() === '$XECUTE("kill A quit 1")'));

    // a server that answers property_set with success and changes nothing (seen on a real IRIS: the red box set
    // JOBSHOWFF when it had no value, but "s JOBSHOWFF=555" at a later breakpoint left it at 123)
    srv.state.ignoreSet = true;
    srv.state.publics.JOBSHOWFF = '123';
    assert.strictEqual(await repl('s JOBSHOWFF=555'), 'JOBSHOWFF=555');
    assert.strictEqual(srv.state.publics.JOBSHOWFF, '555', 'the SET command must be used when property_set changed nothing');
    assert.strictEqual(await repl('w JOBSHOWFF'), '555');
    assert.strictEqual(await repl('set JOBSHOWFF="a b"'), 'JOBSHOWFF="a b"');
    assert.strictEqual(srv.state.publics.JOBSHOWFF, 'a b');
    const setVar = await c.request('setExpression', { expression: 'JOBSHOWFF', value: '777', frameId });
    assert.ok(setVar.success && setVar.body.value === '777', JSON.stringify(setVar));
    // a variable neither way can reach (private to the method here): a clear error, not the old value shown as done
    const priv = await repl('s amount=1');
    assert.ok(priv.startsWith('ERROR amount is still 25000'), priv);
    delete srv.state.publics.amount;
    delete srv.state.publics.JOBSHOWFF;
    srv.state.ignoreSet = false;

    // Continue without a value for rate: the stop on <UNDEFINED> reaches the host with the variable's name
    const stopped2 = c.event('stopped');
    await body('continue', { threadId: 1 });
    const ev = await stopped2;
    assert.strictEqual(ev.body.reason, ownNotice ? 'error' : 'exception');
    assert.strictEqual(ev.body.description, 'Paused on error');
    assert.deepStrictEqual(hostCalls.stopped, ['<UNDEFINED>zMonthly+3^Loan.Calc.1 *rate']);
    assert.strictEqual(undefinedNameIn(hostCalls.stopped[0]), 'rate');
    assert.ok((await body('exceptionInfo', { threadId: 1 })).description.includes('*rate'));

    // Set Value on the watch that has no value (what the prompt does too), then go on
    const frame2 = (await body('stackTrace', { threadId: 1 })).stackFrames[0].id;
    assert.strictEqual((await body('evaluate', { expression: 'rate', context: 'watch', frameId: frame2 })).result, '<UNDEFINED>');
    assert.strictEqual((await body('setExpression', { expression: 'rate', value: '4.5', frameId: frame2 })).value, '4.5');
    assert.strictEqual(srv.state.vars.rate, '4.5');
    assert.strictEqual((await body('evaluate', { expression: 'rate', context: 'watch', frameId: frame2 })).result, '4.5');
    // an expression with a side effect runs once (it used to run twice: once to check it, once by the server)
    assert.strictEqual((await body('setExpression', { expression: 'seq', value: '$i(cnt)', frameId: frame2 })).value, '1');
    assert.strictEqual(srv.state.counter, 1, 'the expression ran ' + srv.state.counter + ' times');
    assert.strictEqual(srv.state.vars.seq, '1');
    // zw of an array with no value of its own: every node below it (it used to print grid: <UNDEFINED>)
    srv.state.vars.gn = 'keyGrid';
    const outputSince = async (n, line) => {
        const before = c.events.filter(e => e.event === 'output').length;
        const result = (await body('evaluate', { expression: line, context: 'repl', frameId: frame2 })).result;
        await new Promise(r => setTimeout(r, 100));
        return { result, out: c.events.filter(e => e.event === 'output').slice(before).map(e => e.body.output).join('') };
    };
    // a public array with no value of its own: the real zwrite prints every node (grid used to show grid: <UNDEFINED>)
    const z1 = await outputSince(0, 'zw grid(gn)');
    assert.strictEqual(z1.result, '');
    assert.strictEqual(z1.out, 'grid("keyGrid")="K1"\r\ngrid("keyGrid","KeyMust")=7\r\ngrid("keyGrid","Keys")="$P(DATA,S,1)"\r\n', JSON.stringify(z1.out));
    const z2 = await outputSince(0, 'zw grid');
    assert.strictEqual(z2.out.split('\r\n').filter(Boolean).length, 4, z2.out);
    // a private variable of the method, which a real zwrite run from here cannot see: read node by node, same lines
    srv.state.vars.pgrid = 'top';
    srv.state.arr['pgrid("a")'] = 1;
    const z3 = await outputSince(0, 'zw pgrid');
    assert.strictEqual(z3.result, 'pgrid="top"\npgrid("a")=1', z3.result);
    delete srv.state.vars.pgrid;
    // undefined: nothing, as in Caché
    const z4 = await outputSince(0, 'zw nothere');
    assert.strictEqual(z4.result + z4.out, '');
    // a text value arrives as text on both kinds of server
    await body('setExpression', { expression: 'who', value: '"Alon P"', frameId: frame2 });
    assert.strictEqual(srv.state.vars.who, 'Alon P');
    const notSettable = await c.request('setExpression', { expression: 'amount*2', value: '1', frameId: frame2 });
    assert.strictEqual(notSettable.success, false);

    // Set Value in the Variables view
    const scopes = await body('scopes', { frameId: frame2 });
    const ref = scopes.scopes[0].variablesReference;
    assert.strictEqual((await body('setVariable', { variablesReference: ref, name: 'months', value: '24' })).value, '24');
    assert.strictEqual((await body('setVariable', { variablesReference: ref, name: 'total', value: '"n/a"' })).value, '"n/a"');
    assert.strictEqual(srv.state.vars.total, 'n/a');

    const ended = c.event('terminated');
    await body('continue', { threadId: 1 });
    await ended;
    assert.ok(c.events.some(e => e.event === 'output' && e.body.output.includes('pay=725.69')));
    assert.deepStrictEqual(hostCalls.ended, []);
    assert.ok(hostCalls.resumed >= 3, 'the host hears about every continue and the end');
    assert.ok(hostCalls.log.some(l => l.startsWith('>> property_set')), 'the protocol trace is written');
    session.shutdown();
    srv.close();
    return hostCalls;
}

function units() {
    assert.deepStrictEqual(parseConsoleLine('amount*2'), { kind: 'expr', expression: 'amount*2' });
    assert.deepStrictEqual(parseConsoleLine('s'), { kind: 'expr', expression: 's' });
    assert.deepStrictEqual(parseConsoleLine('d = 5'), { kind: 'expr', expression: 'd = 5' });
    assert.deepStrictEqual(parseConsoleLine('S x=1').kind, 'set');
    assert.deepStrictEqual(parseConsoleLine('set a(1,"x,y")="p,q",b=$p(a,",",2)').assignments,
        [{ target: 'a(1,"x,y")', expression: '"p,q"' }, { target: 'b', expression: '$p(a,",",2)' }]);
    assert.deepStrictEqual(parseConsoleLine('set ^g(1)=5'), { kind: 'xecute', code: 'set ^g(1)=5' });
    assert.deepStrictEqual(parseConsoleLine('set obj.Name="x"').kind, 'xecute');
    assert.deepStrictEqual(parseConsoleLine('set:x>1 y=2').kind, 'xecute');
    assert.deepStrictEqual(parseConsoleLine('set x=(a=b)').assignments, [{ target: 'x', expression: '(a=b)' }]);
    assert.deepStrictEqual(parseConsoleLine('w !,"a",?10,b').args,
        [{ kind: 'newline' }, { kind: 'expr', expression: '"a"' }, { kind: 'tab', expression: '10' }, { kind: 'expr', expression: 'b' }]);
    assert.deepStrictEqual(parseConsoleLine('zw'), { kind: 'zwrite', names: [] });
    assert.deepStrictEqual(parseConsoleLine('do ##class(A.B).C()').kind, 'xecute');
    assert.strictEqual(parseConsoleLine('goto x').kind, 'blocked');
    assert.strictEqual(parseConsoleLine('h 5').kind, 'xecute');
    assert.strictEqual(parseConsoleLine('h').kind, 'expr');
    assert.strictEqual(undefinedNameIn('<UNDEFINED>zGetData+3^My.App.Cls.1 *arr(1,"x")'), 'arr(1,"x")');
    assert.strictEqual(undefinedNameIn('<DIVIDE>Calc+12^WBLRCALC'), undefined);
    assert.strictEqual(zwValue('5'), '5'); assert.strictEqual(zwValue('05'), '"05"'); assert.strictEqual(zwValue('-.5'), '-.5');
    assert.strictEqual(zwValue('a"b'), '"a""b"'); assert.strictEqual(zwValue(''), '""');

    const methods = findMethods(CLASS_TEXT);
    assert.deepStrictEqual(methods.map(m => [m.name, m.sigLine, m.braceLine, m.endLine]), [['Monthly', 3, 4, 10]]);
    assert.deepStrictEqual(offsetOfLine(methods, 8), { method: 'Monthly', offset: 3 });
    assert.strictEqual(offsetOfLine(methods, 4), undefined);
    assert.strictEqual(lineOfOffset(methods, 'Monthly', 3), 8);
    assert.strictEqual(docNameOfText(CLASS_TEXT, '/x/Calc.cls'), 'Loan.Calc.cls');
    assert.strictEqual(docNameOfText('ROUTINE WBLRCALC [Type=INT]\nCalc ;', '/x/whatever.int'), 'WBLRCALC.int');
    assert.strictEqual(docNameOfText('Calc ;\n quit', 'c:\\src\\WBLRCALC.mac'), 'WBLRCALC.mac');
    const rtn = 'ROUTINE WBLRSHOWFF [Type=INT]\nStart ;\n quit\nSetGrid\n Set gn="keyGrid"\n Set grid(gn)=1';
    assert.strictEqual(routinePlace(rtn, 6, 'WBLRSHOWFF'), 'SetGrid+2^WBLRSHOWFF');
    assert.strictEqual(routinePlace(rtn, 4, 'WBLRSHOWFF'), 'SetGrid^WBLRSHOWFF');
    assert.strictEqual(routinePlace(' quit', 1, 'X'), undefined);
}

(async () => {
    units();
    console.log('ok  parser and class map');
    for (const mode of ['expression', 'literal']) {
        const calls = await full(mode, mode === 'literal');
        const note = calls.log.some(l => l.includes('stores the text of a set as it is'));
        assert.strictEqual(note, mode === 'literal');
        console.log(`ok  full session, server that treats a set value as ${mode === 'literal' ? 'text' : 'an expression'}`);
    }
    process.exit(0);
})().catch(e => { console.error('FAILED:', e && e.stack || e); process.exit(1); });
