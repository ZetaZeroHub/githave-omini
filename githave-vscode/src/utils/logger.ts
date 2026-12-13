import * as vscode from 'vscode';

let outputChannel: vscode.OutputChannel;

export function initLogger() {
    outputChannel = vscode.window.createOutputChannel('GitHave AI');
}

export function log(message: string) {
    const timestamp = new Date().toISOString();
    const formatted = `[${timestamp}] ${message}`;
    outputChannel?.appendLine(formatted);
    console.log(`(GitHave AI) ${formatted}`);
}

export function logError(message: string, error?: unknown) {
    const timestamp = new Date().toISOString();
    const errMsg = error instanceof Error ? error.name : '';
    const formatted = `[${timestamp}] ERROR: ${message} ${errMsg}`;
    outputChannel?.appendLine(formatted);
    console.error(`(GitHave AI) ${formatted}`);
}

export function showOutput() {
    outputChannel?.show();
}
