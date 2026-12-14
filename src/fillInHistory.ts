// The Fill-in tab's History and Favorites: code that was RUN from the Fill-in tab (filled in and run, or pasted /
// typed there and run). Code that Ctrl+Alt+R sends straight to the terminal (nothing to fill in) is not kept, and
// neither is code that was opened in the Fill-in tab and cleared without running.
//
// One entry per distinct code (the code as written, with its variables): running it again moves it to the top and
// keeps the values it was run with last, so loading it fills the fields in again. A favorite is an entry with a star:
// it stays when the history is cleared and is never dropped for space. Stored in globalState, like the snippets, so
// it is the same in every workspace on this machine.

import type { SavedClass, KillNote } from './snippets';

export interface HistoryEntry {
    id: string;
    /** the code as it was in the Fill-in tab, variables as written */
    code: string;
    /** what was typed in the fields, by slot key (only the non-empty ones) */
    values: Record<string, string>;
    /** the object choice for `..Method(` / `$this` code */
    object?: { mode: string; value: string };
    cls?: SavedClass;
    bodyKills?: KillNote[];
    /** the namespace it ran in */
    namespace?: string;
    /** the terminal it ran in (its tab name) */
    terminal?: string;
    /** last run, ms since 1970 */
    at: number;
    runs: number;
    fav?: boolean;
}

export const HISTORY_KEY = 'iris-terminal.fillInHistory';
export const HISTORY_MAX = 10;                  // entries without a star; the oldest go first (favorites are not counted)

/** Storage the list lives in (VS Code's globalState; a plain object in the tests). */
export interface HistoryStore {
    get<T>(key: string): T | undefined;
    update(key: string, value: unknown): Thenable<void> | Promise<void>;
}

const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const sameCode = (a: string, b: string) => a.replace(/\r\n?/g, '\n').trimEnd() === b.replace(/\r\n?/g, '\n').trimEnd();

/** The list, newest first (favorites are not moved to the top here: the view shows them in their own tab). */
export function getHistory(store: HistoryStore): HistoryEntry[] {
    const raw = store.get<unknown>(HISTORY_KEY);
    if (!Array.isArray(raw)) return [];
    return raw.filter((e: any) => e && typeof e.id === 'string' && typeof e.code === 'string' && typeof e.at === 'number')
        .map((e: any) => ({ ...e, values: e.values && typeof e.values === 'object' ? e.values : {}, runs: Number(e.runs) || 1 }));
}

async function put(store: HistoryStore, list: HistoryEntry[]) {
    list.sort((a, b) => b.at - a.at);
    let plain = 0;
    const kept = list.filter(e => e.fav || ++plain <= HISTORY_MAX);
    await store.update(HISTORY_KEY, kept);
}

/** A run from the Fill-in tab: a new entry, or the same code's entry moved to the top with these values. */
export async function recordRun(store: HistoryStore, run: Omit<HistoryEntry, 'id' | 'at' | 'runs' | 'fav'>, now = Date.now()): Promise<HistoryEntry> {
    const list = getHistory(store);
    run = { ...run, code: run.code.replace(/\r\n?/g, '\n').trimEnd() };      // kept with plain line ends
    const values: Record<string, string> = {};
    for (const [k, v] of Object.entries(run.values || {})) if (typeof v === 'string' && v.trim() !== '') values[k] = v;
    const i = list.findIndex(e => sameCode(e.code, run.code));
    const entry: HistoryEntry = i >= 0
        ? { ...list[i], ...run, values, id: list[i].id, at: now, runs: list[i].runs + 1, fav: list[i].fav }
        : { ...run, values, id: newId(), at: now, runs: 1 };
    if (!entry.object) delete entry.object;
    if (i >= 0) list.splice(i, 1);
    list.unshift(entry);
    await put(store, list);
    return entry;
}

export function getEntry(store: HistoryStore, id: string): HistoryEntry | undefined {
    return getHistory(store).find(e => e.id === id);
}

export async function setFavorite(store: HistoryStore, id: string, fav: boolean): Promise<void> {
    const list = getHistory(store);
    const e = list.find(x => x.id === id);
    if (!e) return;
    if (fav) e.fav = true; else delete e.fav;
    await put(store, list);
}

export async function deleteEntry(store: HistoryStore, id: string): Promise<void> {
    await put(store, getHistory(store).filter(e => e.id !== id));
}

/** Clear history: everything but the favorites. Returns how many entries went. */
export async function clearHistory(store: HistoryStore): Promise<number> {
    const list = getHistory(store);
    const kept = list.filter(e => e.fav);
    await put(store, kept);
    return list.length - kept.length;
}

/** The first line that says something, for a list row. */
export function titleOf(code: string, max = 80): string {
    const line = code.split(/\r?\n/).map(l => l.trim()).find(l => l !== '' && !/^(\/\/|;|#;)/.test(l)) ?? code.trim();
    const more = code.trim().split(/\r?\n/).length > 1 ? ' …' : '';
    return (line.length > max ? line.slice(0, max - 1) + '…' : line) + more;
}
