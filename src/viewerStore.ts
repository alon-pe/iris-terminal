// Where the Data Inspector's captures are kept between sessions: one JSON file in the extension's own storage folder
// (globalStorageUri/data-inspector.json) instead of VS Code's globalState. globalState is loaded by every VS Code
// window at startup and rewritten as a whole on every change, so megabytes of zw output there slowed VS Code down.
// The file is only read when this extension starts and written at most once a second.
//
// Captures saved by earlier versions (in globalState) are moved into the file once, the first time.

import * as vscode from 'vscode';

const FILE_NAME = 'data-inspector.json';
const SAVE_DELAY_MS = 1000;

export class ViewerStore {
    private timer: NodeJS.Timeout | undefined;
    private pending: unknown;
    private writing: Promise<void> = Promise.resolve();

    constructor(private readonly ctx: vscode.ExtensionContext, private readonly legacyKey: string) {}

    private get file(): vscode.Uri { return vscode.Uri.joinPath(this.ctx.globalStorageUri, FILE_NAME); }

    /** The saved state (or what an earlier version kept in globalState, moved into the file now). */
    async load(): Promise<unknown> {
        try {
            const bytes = await vscode.workspace.fs.readFile(this.file);
            return JSON.parse(Buffer.from(bytes).toString('utf8'));
        } catch {
            // no file yet: take over the old globalState copy, if any
            const old = this.ctx.globalState.get<unknown>(this.legacyKey);
            if (old !== undefined) {
                try {
                    await this.write(old);
                    await this.ctx.globalState.update(this.legacyKey, undefined);
                } catch (e) {
                    console.error('IRIS Terminal: could not move the Data Inspector captures to their file', e);
                }
            }
            return old;
        }
    }

    /** Saves soon (changes within a second are written together). */
    save(state: unknown) {
        this.pending = state;
        if (this.timer) clearTimeout(this.timer);
        this.timer = setTimeout(() => { this.timer = undefined; void this.flush(); }, SAVE_DELAY_MS);
    }

    /** Writes what is waiting now (also called when VS Code closes). */
    async flush(): Promise<void> {
        if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
        if (this.pending === undefined) return this.writing;
        const state = this.pending;
        this.pending = undefined;
        this.writing = this.writing.then(() => this.write(state)).catch(e => console.error('IRIS Terminal: could not save the Data Inspector captures', e));
        return this.writing;
    }

    private async write(state: unknown) {
        await vscode.workspace.fs.createDirectory(this.ctx.globalStorageUri);
        const tmp = vscode.Uri.joinPath(this.ctx.globalStorageUri, FILE_NAME + '.tmp');
        await vscode.workspace.fs.writeFile(tmp, Buffer.from(JSON.stringify(state), 'utf8'));
        await vscode.workspace.fs.rename(tmp, this.file, { overwrite: true });
    }
}
