// The CodeLenses shown on label / function / method signature lines, next to the InterSystems extension's
// "Debug | Copy Invocation": "Run in Terminal", and "Debug" for this extension's own debugger (src/debug).

import * as vscode from 'vscode';
import { findSignatures } from './methodRun';
import { DEBUG_LENS_ENABLED_KEY, debugLensTitle } from './debug/debugFeature';

export const RUN_LENS_SELECTOR: vscode.DocumentSelector = [
    { language: 'objectscript' },          // .mac
    { language: 'objectscript-int' },      // .int
    { language: 'objectscript-class' }     // .cls
];

export const RUN_LENS_ENABLED_KEY = 'iris-terminal.runLens.enabled';
const MAX_LINES = 50000;                   // a signature scan of a file this big is not worth it

export class RunLensProvider implements vscode.CodeLensProvider, vscode.Disposable {
    private readonly changed = new vscode.EventEmitter<void>();
    readonly onDidChangeCodeLenses = this.changed.event;

    refresh() { this.changed.fire(); }

    provideCodeLenses(doc: vscode.TextDocument): vscode.CodeLens[] {
        const config = vscode.workspace.getConfiguration();
        const run = config.get<boolean>(RUN_LENS_ENABLED_KEY, true);
        const debug = config.get<boolean>(DEBUG_LENS_ENABLED_KEY, true);
        if (!run && !debug) return [];
        if (doc.lineCount > MAX_LINES) return [];
        const isClass = doc.languageId === 'objectscript-class';
        const debugTitle = debugLensTitle();
        const lenses: vscode.CodeLens[] = [];
        for (const sig of findSignatures(doc.getText(), isClass)) {
            const range = new vscode.Range(sig.line, 0, sig.line, 0);
            // an instance method cannot be started by itself, so it gets no Debug link
            if (debug && sig.kind !== 'method') {
                lenses.push(new vscode.CodeLens(range, {
                    title: debugTitle,
                    tooltip: 'Debug this with IRIS Terminal Bridge: values can be set from Watch and the Debug Console takes ObjectScript commands (parameters are asked first)',
                    command: 'iris-terminal.debugMethod',
                    arguments: [doc.uri, sig.line]
                }));
            }
            if (run) {
                lenses.push(new vscode.CodeLens(range, {
                    title: 'Run in Terminal',
                    tooltip: 'Send a call to this to the IRIS terminal and run it (parameters are asked first)',
                    command: 'iris-terminal.runMethod',
                    arguments: [doc.uri, sig.line]
                }));
            }
        }
        return lenses;
    }

    dispose() { this.changed.dispose(); }
}
