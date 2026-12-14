// The Fill-in tab's History / Favorites store (src/fillInHistory.ts).     node scripts/fillinhistory-selftest.js
const assert = require('assert');
const h = require('../out/fillInHistory');
const mem = () => { const d = {}; return { get: k => d[k], update: async (k, v) => { d[k] = JSON.parse(JSON.stringify(v)); }, d }; };
(async () => {
    const st = mem();
    assert.deepStrictEqual(h.getHistory(st), []);
    let t = 1000;
    const a = await h.recordRun(st, { code: 's x=$$Get^Rtn(id)', values: { 'variable:id': '5', 'variable:z': '  ' }, namespace: 'ACC', terminal: 'Dev' }, t++);
    assert.deepStrictEqual(a.values, { 'variable:id': '5' }, 'empty values are not kept');
    await h.recordRun(st, { code: 'd ^Other', values: {} }, t++);
    // the same code again (line ends / trailing spaces differ): one entry, moved up, new values, counted
    const again = await h.recordRun(st, { code: 's x=$$Get^Rtn(id)\r\n', values: { 'variable:id': '7' }, namespace: 'USER' }, t++);
    let list = h.getHistory(st);
    assert.strictEqual(list.length, 2);
    assert.strictEqual(list[0].id, a.id);
    assert.deepStrictEqual([again.runs, list[0].values, list[0].namespace], [2, { 'variable:id': '7' }, 'USER']);
    // favorites: kept by Clear history, never dropped for space
    await h.setFavorite(st, a.id, true);
    assert.strictEqual(await h.clearHistory(st), 1);
    list = h.getHistory(st);
    assert.deepStrictEqual(list.map(e => [e.code, !!e.fav]), [['s x=$$Get^Rtn(id)', true]]);
    for (let i = 0; i < h.HISTORY_MAX + 20; i++) await h.recordRun(st, { code: 'w ' + i, values: {} }, t++);
    list = h.getHistory(st);
    assert.strictEqual(list.filter(e => !e.fav).length, h.HISTORY_MAX, 'at most HISTORY_MAX plain entries');
    assert.ok(list.some(e => e.id === a.id && e.fav), 'the favorite stays though it is the oldest');
    assert.strictEqual(list.filter(e => !e.fav)[0].code, 'w ' + (h.HISTORY_MAX + 19), 'newest first');
    assert.ok(!list.some(e => e.code === 'w 0'), 'the oldest plain ones went');
    // un-star: an old entry is then past the limit and goes, like any other
    await h.setFavorite(st, a.id, false);
    assert.strictEqual(h.getEntry(st, a.id), undefined);
    // delete
    const d = h.getHistory(st)[3];
    await h.deleteEntry(st, d.id);
    assert.strictEqual(h.getEntry(st, d.id), undefined);
    // a run of a favorite keeps its star
    const f = await h.recordRun(st, { code: 'zw ^G', values: {} }, t++);
    await h.setFavorite(st, f.id, true);
    await h.recordRun(st, { code: 'zw ^G', values: {} }, t++);
    assert.ok(h.getEntry(st, f.id).fav);
    // titles
    assert.strictEqual(h.titleOf('  // note\n s a=1\n w a'), 's a=1 …');
    assert.strictEqual(h.titleOf('w 1'), 'w 1');
    // junk in storage is ignored
    st.d[h.HISTORY_KEY] = [{ nope: 1 }, null, { id: 'x', code: 'w 2', at: 5 }];
    assert.deepStrictEqual(h.getHistory(st).map(e => [e.id, e.runs]), [['x', 1]]);
    console.log('ok  Fill-in History store: one entry per code, values kept, favorites survive Clear and the size limit');
})().catch(e => { console.error('FAILED', e); process.exit(1); });
