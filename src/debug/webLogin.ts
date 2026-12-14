// Signs in to the server's web API (the same /api/atelier the InterSystems extension uses) and reads what the
// debugger needs from it: the API version and the session cookies that the debug WebSocket is opened with.
// No vscode import, so it can be tested against a fake server on its own.

import * as http from 'http';
import * as https from 'https';

export interface WebServer {
    scheme: 'http' | 'https';
    host: string;
    port: number;
    /** '' or '/something' */
    pathPrefix: string;
}

export interface WebLogin {
    /** HTTP status of the sign-in request */
    status: number;
    /** the API level of the server (1, 2, ... 8); 0 when the answer did not say */
    apiVersion: number;
    /** server version text, when the server told */
    serverVersion: string;
    /** "name=value; name=value" for the Cookie header, '' when the server set none */
    cookie: string;
    /** the namespaces the user may use (upper case), when the server listed them */
    namespaces: string[];
    /** what went wrong, when status is not 200 */
    problem?: string;
}

export interface LoginOptions { rejectUnauthorized: boolean; timeoutMs: number }

export function normalizePrefix(prefix: string | undefined): string {
    let p = (prefix || '').trim();
    if (p && !p.startsWith('/')) p = '/' + p;
    return p.replace(/\/+$/, '');
}

function cookieHeader(setCookie: string[] | undefined): string {
    const jar = new Map<string, string>();
    for (const line of setCookie ?? []) {
        const first = line.split(';')[0];
        const eq = first.indexOf('=');
        if (eq <= 0) continue;
        const name = first.slice(0, eq).trim();
        const value = first.slice(eq + 1).trim();
        if (!value || /max-age=0\b/i.test(line)) jar.delete(name); else jar.set(name, value);
    }
    return [...jar].map(([n, v]) => `${n}=${v}`).join('; ');
}

/** GET {prefix}/api/atelier/ with the user's name and password. Never rejects: problems come back in `problem`. */
export function atelierLogin(server: WebServer, username: string, password: string, o: LoginOptions): Promise<WebLogin> {
    return new Promise(resolve => {
        const headers: Record<string, string> = { Accept: 'application/json' };
        if (username) headers.Authorization = 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64');
        const lib = server.scheme === 'http' ? http : https;
        const opts: https.RequestOptions = {
            method: 'GET', host: server.host, port: server.port, path: server.pathPrefix + '/api/atelier/',
            headers, timeout: o.timeoutMs
        };
        if (server.scheme === 'https') opts.rejectUnauthorized = o.rejectUnauthorized;
        const fail = (status: number, problem: string): WebLogin =>
            ({ status, apiVersion: 0, serverVersion: '', cookie: '', namespaces: [], problem });
        let done = false;
        const finish = (r: WebLogin) => { if (!done) { done = true; resolve(r); } };
        const req = lib.request(opts, res => {
            const chunks: Buffer[] = [];
            res.on('data', ch => chunks.push(ch as Buffer));
            res.on('end', () => {
                const status = res.statusCode || 0;
                const text = Buffer.concat(chunks).toString('utf8');
                if (status === 401) { finish(fail(401, 'The server rejected the username or password (HTTP 401).')); return; }
                if (status < 200 || status >= 300) { finish(fail(status, `The server answered HTTP ${status} for ${opts.path}.`)); return; }
                let content: any;
                try { content = JSON.parse(text)?.result?.content; } catch { content = undefined; }
                if (!content) { finish(fail(status, 'The server answered, but not the way the Atelier web API does. Check the web server address and path prefix.')); return; }
                finish({
                    status,
                    apiVersion: typeof content.api === 'number' ? content.api : Number(content.api) || 0,
                    serverVersion: typeof content.version === 'string' ? content.version : '',
                    cookie: cookieHeader(res.headers['set-cookie']),
                    namespaces: Array.isArray(content.namespaces) ? content.namespaces.map((n: unknown) => String(n).toUpperCase()) : []
                });
            });
        });
        req.on('timeout', () => req.destroy(new Error(`no answer within ${Math.round(o.timeoutMs / 1000)} s`)));
        req.on('error', err => finish(fail(0, `Could not reach ${server.scheme}://${server.host}:${server.port}${server.pathPrefix}: ${err.message}`)));
        req.end();
    });
}

/** Ends the web session the cookies belong to, so it does not keep a license until it times out. Best effort. */
export function atelierLogout(server: WebServer, cookie: string, o: LoginOptions): Promise<void> {
    return new Promise(resolve => {
        if (!cookie) { resolve(); return; }
        const lib = server.scheme === 'http' ? http : https;
        const opts: https.RequestOptions = {
            method: 'GET', host: server.host, port: server.port, path: server.pathPrefix + '/api/atelier/?CacheLogout=end',
            headers: { Cookie: cookie, Accept: 'application/json' }, timeout: Math.min(o.timeoutMs, 8000)
        };
        if (server.scheme === 'https') opts.rejectUnauthorized = o.rejectUnauthorized;
        const req = lib.request(opts, res => { res.resume(); res.on('end', () => resolve()); });
        req.on('timeout', () => req.destroy());
        req.on('error', () => resolve());
        req.end();
    });
}

/** The address of the server's debug WebSocket. */
export function debugSocketUrl(server: WebServer, apiVersion: number): string {
    const proto = server.scheme === 'https' ? 'wss' : 'ws';
    return `${proto}://${server.host}:${server.port}${server.pathPrefix}/api/atelier/v${Math.max(1, apiVersion)}/%25SYS/debug`;
}
