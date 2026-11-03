// Manage Locks: pure logic (no vscode import) so it can be tested on its own.
//
// The lock table is read in %SYS through the same class query the Management Portal's Locks page uses
// (%SYS.LockQuery:WebList, falling back to :List on servers that do not have it), and locks are removed with
// SYS.Lock.DeleteOneLock / DeleteAllLocks, the calls behind the Portal's "Remove" and "Remove all locks for
// process". The programs are typed into a hidden session (see watchClient.ts) and print a framed, escaped answer
// (see globalWatch.ts for the framing). They switch to %SYS and back, so the session stays where it was.

import { ERR_PART, enc, marker, osString, unescapeText } from './globalWatch';

export interface LockRow {
    owner: string;          // as the server shows it: the process id (or a remote client)
    pid: string;            // the process id at the start of owner ('' for a remote client)
    osUser: string;
    user: string;           // IRIS user of the owner process
    mode: string;           // LockZA, Exclusive, WaitLockZAExact ...
    routine: string;        // where the owner is (RoutineInfo, e.g. +25^%ZWMESMANL), when the server gives it
    reference: string;      // ^Queue("All")
    directory: string;      // the database directory
    system: string;         // remote system, if any
    removable: boolean;
    key: string;            // what DeleteOneLock takes: the DeleteID / DelKey, else the reference itself
    keyType: 0 | 1;         // 1 = key is a DeleteID / DelKey, 0 = a lock reference
    raw: Record<string, string>;   // every column the query returned
}

export interface LockList { rows: LockRow[]; query: string; columns: string[]; error?: string }

const inSys = (id: number, body: string) =>
    `s zwns=$namespace w ${marker(id, 'B')} try { s $namespace="%SYS" ${body}} ` + ERR_PART(id) + `s $namespace=zwns w ${marker(id, 'Z')}`;

/** Lists the lock table: "@Q|query", "@H|col|col...", then "@R|value|value..." per lock (+ OS user and user). */
export function buildListLocksProgram(id: number): string {
    const addField = (src: string) => `${enc(src)}s zwo=zwo_"|"_zwe `;
    const body =
        // the Portal's query first; a server without it (or where it will not start) uses :List
        `s zwqn="WebList",zwst=0 try { s zwr=##class(%ResultSet).%New("%SYS.LockQuery:WebList"),zwst=zwr.Execute() } catch { s zwst=0 } ` +
        `i 'zwst { s zwqn="List",zwr=##class(%ResultSet).%New("%SYS.LockQuery:List"),zwst=zwr.Execute() } ` +
        `i 'zwst { s zwu=$system.Status.GetErrorText(zwst) ${enc('zwu')}w ${marker(id, 'X|')}_zwe } else { ` +
        `w "@Q|"_zwqn s zwn=zwr.GetColumnCount(),zwpi=0,zwo="@H" k zwpc ` +
        `f zwj=1:1:zwn { s zwu=zwr.GetColumnName(zwj) s zwlc=$zcvt(zwu,"L") i 'zwpi,(zwlc="pid")||(zwlc="owner")||(zwlc["processclient") { s zwpi=zwj } ${addField('zwu')}} ` +
        `w zwo_"|@OSUser|@User|@PID" ` +
        `f { q:'zwr.Next()  s zwo="@R" f zwj=1:1:zwn { s zwu=zwr.GetData(zwj) ${addField('zwu')}} ` +
        // who owns it: OS user and IRIS user of the owner process (looked up once per process)
        `s zwpid=$s(zwpi:+zwr.GetData(zwpi),1:0),zwu="",zwv="" ` +
        `i zwpid>0 { i '$d(zwpc(zwpid)) { s zwpc(zwpid)="" try { s zwpo=##class(%SYS.ProcessQuery).%OpenId(zwpid) i $isobject(zwpo) { s zwpc(zwpid)=$lb(zwpo.OSUserName,zwpo.UserName) } } catch { s zwpo="" } } ` +
        `s zwl=zwpc(zwpid) i zwl'="" { s zwu=$lg(zwl,1),zwv=$lg(zwl,2) } } ` +
        `${addField('zwu')}s zwu=zwv ${addField('zwu')}w zwo_"|"_$s(zwpid>0:zwpid,1:"") } ` +
        `w ${marker(id, 'E|')} } `;
    return inSys(id, body);
}

/** Removes one lock: DeleteOneLock(key, owner, keyType); if that finds nothing with the owner given, once more without it. */
export function buildRemoveLockProgram(id: number, key: string, keyType: 0 | 1, owner: string): string {
    const k = osString(key), o = osString(/^\d+$/.test(owner) ? owner : '');
    const body =
        `s zwd=##class(SYS.Lock).DeleteOneLock(${k},${o},${keyType}) ` +
        (o !== '""' ? `i 'zwd { s zwd=##class(SYS.Lock).DeleteOneLock(${k},"",${keyType}) } ` : '') +
        `w "@D|"_(+zwd) w ${marker(id, 'E|')} `;
    return inSys(id, body);
}

/** Removes every lock of a process: DeleteAllLocks(pid). An error status comes back as its text. */
export function buildRemoveAllProgram(id: number, pid: string): string {
    if (!/^\d+$/.test(pid)) throw new Error(`"${pid}" is not a process id`);
    const body =
        `s zwd=##class(SYS.Lock).DeleteAllLocks(${pid}) ` +
        `s zwu=$s(($e(zwd)="0")&&($l(zwd)>1):$system.Status.GetErrorText(zwd),1:"") ${enc('zwu')}w "@D|"_zwe w ${marker(id, 'E|')} `;
    return inSys(id, body);
}

const strip = (s: string) => s.replace(/[\r\n]/g, '');
function frameError(text: string, id: number, encoding: string): string | undefined {
    const xi = text.indexOf(`@@WS${id}X|`);
    if (xi >= 0) return unescapeText(text.slice(xi + `@@WS${id}X|`.length), encoding).trim() || 'Unknown error';
    if (text.indexOf(`@@WS${id}E|`) < 0) return 'The server gave no answer (the command may have been rejected)';
    return undefined;
}

const pick = (raw: Record<string, string>, ...names: string[]) => { for (const n of names) if (raw[n] !== undefined && raw[n] !== '') return raw[n]; return ''; };

export function parseLockList(payload: string, id: number, encoding: string): LockList {
    const text = strip(payload);
    const err = frameError(text, id, encoding);
    if (err) return { rows: [], query: '', columns: [], error: err };
    const body = text.slice(0, text.indexOf(`@@WS${id}E|`));
    const q = /@Q\|([A-Za-z]+)/.exec(body);
    const hAt = body.indexOf('@H|');
    if (hAt < 0) return { rows: [], query: q?.[1] ?? '', columns: [], error: 'The lock list came back without its column names' };
    const recs = body.slice(hAt).split('@R|');
    const columns = recs[0].slice(3).split('|').map(c => unescapeText(c, encoding));
    const rows: LockRow[] = recs.slice(1).map(rec => {
        const vals = rec.split('|').map(v => unescapeText(v, encoding));
        const raw: Record<string, string> = {};
        columns.forEach((c, i) => { raw[c] = vals[i] ?? ''; });
        const delId = pick(raw, 'DeleteID', 'DelKey');
        const reference = pick(raw, 'Reference', 'FullReference', 'LockString');
        const removable = raw['Removable'] === undefined ? true : !/^(0|no|false)?$/i.test(raw['Removable'].trim());
        return {
            owner: pick(raw, 'Pid', 'ProcessClient', 'Owner', 'PidInternal'),
            // the PID the server side read from the owner column; else the digits the owner starts with
            pid: /^\d+$/.test(raw['@PID'] ?? '') ? raw['@PID'] : ((/^\s*\*?\s*(\d+)/.exec(pick(raw, 'Pid', 'ProcessClient', 'Owner', 'PidInternal')) ?? [])[1] ?? ''),
            routine: pick(raw, 'RoutineInfo'),
            osUser: raw['@OSUser'] ?? '', user: raw['@User'] ?? '',
            mode: pick(raw, 'ModeCount', 'Mode'),
            reference,
            directory: pick(raw, 'Directory', 'Sfn'),
            system: raw['System'] ?? '',
            removable,
            key: delId || reference, keyType: delId ? 1 : 0,
            raw
        };
    });
    return { rows, query: q?.[1] ?? '', columns };
}

/** The answer of a remove: how many were removed (DeleteOneLock: 1 / 0), or the error. */
export function parseRemove(payload: string, id: number, encoding: string): { result: string; error?: string } {
    const text = strip(payload);
    const err = frameError(text, id, encoding);
    if (err) return { result: '', error: err };
    const m = /@D\|([^@]*)/.exec(text);
    return { result: m ? unescapeText(m[1], encoding).trim() : '' };
}

/** Same lock in two lists (to tell whether a remove took): same owner, reference and database. */
export const sameLock = (a: LockRow, b: LockRow) => a.owner === b.owner && a.reference === b.reference && a.directory === b.directory;
export const isWaiting = (r: LockRow) => /wait/i.test(r.mode);
