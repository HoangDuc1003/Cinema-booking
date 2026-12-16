import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const CLERK_FAPI_DEFAULT = 'https://frontend-api.clerk.dev';
const UPSTREAM_TIMEOUT_MS = 15_000;
const BODYLESS_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const HOP_BY_HOP_HEADERS = new Set([
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
]);
const FETCH_DECODED_RESPONSE_HEADERS = new Set(['content-encoding', 'content-length']);

export const config = {
    api: {
        bodyParser: false,
    },
};

const firstHeaderValue = (headers, names) => {
    for (const name of names) {
        const value = headers?.[name];
        if (Array.isArray(value) && value.length) return String(value[0]);
        if (value) return String(value);
    }
    return '';
};

const getClientIp = (req) => {
    const trustedValue = firstHeaderValue(req.headers, [
        'x-vercel-forwarded-for',
        'x-real-ip',
        'x-forwarded-for',
    ]);
    return trustedValue.split(',')[0].trim();
};

const getRequestUrl = (req) => new URL(
    req.url || '/',
    `https://${firstHeaderValue(req.headers, ['host']) || 'localhost'}`,
);

const getClerkPath = (req) => {
    const requestUrl = getRequestUrl(req);
    const routedPath = requestUrl.searchParams.get('_clerk_path');
    if (routedPath) return routedPath.startsWith('/') ? routedPath : `/${routedPath}`;
    return '/';
};

const getProxyUrl = (req, env) => {
    const configured = String(env.CLERK_PROXY_URL || '').trim();
    if (configured) return configured;

    const requestUrl = getRequestUrl(req);
    return `${requestUrl.origin}/__clerk`;
};

const getUpstreamUrl = (req, env) => {
    const fapi = new URL(String(env.CLERK_FAPI || CLERK_FAPI_DEFAULT).trim());
    if (fapi.protocol !== 'https:' || fapi.username || fapi.password) throw new Error('Invalid Clerk URL');
    const requestUrl = getRequestUrl(req);
    const query = new URLSearchParams(requestUrl.search);
    query.delete('_clerk_path');
    fapi.pathname = getClerkPath(req);
    fapi.search = query.toString();
    return fapi;
};

const getForwardHeaders = (req, proxyUrl, secretKey) => {
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers || {})) {
        const lowerName = name.toLowerCase();
        if (HOP_BY_HOP_HEADERS.has(lowerName) || lowerName === 'host' || lowerName === 'content-length') {
            continue;
        }
        if (Array.isArray(value)) headers.set(name, value.join(', '));
        else if (value !== undefined) headers.set(name, String(value));
    }

    headers.set('Clerk-Proxy-Url', proxyUrl);
    headers.set('Clerk-Secret-Key', secretKey);
    headers.set('X-Forwarded-For', getClientIp(req));
    return headers;
};

const rewriteRedirect = (location, upstreamUrl, proxyUrl) => {
    const target = new URL(location, upstreamUrl);
    if (target.protocol !== 'https:' || target.username || target.password) throw new Error('Invalid redirect');
    // Preserve external HTTPS identity provider flows, e.g. Google sign-in.
    if (target.origin !== upstreamUrl.origin) return target.href;
    const proxy = new URL(proxyUrl);
    if (proxy.protocol !== 'https:' || proxy.username || proxy.password) throw new Error('Invalid proxy URL');
    proxy.pathname = proxy.pathname.replace(/\/$/, '') + target.pathname;
    proxy.search = target.search;
    proxy.hash = target.hash;
    return proxy.toString();
};

const copyResponseHeaders = (res, upstream, upstreamUrl, proxyUrl) => {
    let setCookies = [];
    for (const [name, value] of upstream.headers.entries()) {
        const lowerName = name.toLowerCase();
        if (HOP_BY_HOP_HEADERS.has(lowerName) || FETCH_DECODED_RESPONSE_HEADERS.has(lowerName)) continue;
        if (lowerName === 'set-cookie') {
            setCookies = typeof upstream.headers.getSetCookie === 'function'
                ? upstream.headers.getSetCookie()
                : [value];
            continue;
        }
        res.setHeader(
            name,
            lowerName === 'location' ? rewriteRedirect(value, upstreamUrl, proxyUrl) : value,
        );
    }
    if (setCookies.length) res.setHeader('set-cookie', setCookies);
};

export const handleClerkProxy = async (req, res, env = globalThis.process?.env || {}) => {
    const secretKey = String(env.CLERK_SECRET_KEY || '').trim();
    if (!secretKey) {
        res.statusCode = 500;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ error: 'CLERK_PROXY_NOT_CONFIGURED' }));
        return;
    }

    // Bounds the wait for Clerk to answer. It must not cover the body: a slow
    // phone can take longer than this to download clerk-js, and sign-in needs it.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
    try {
        const upstreamUrl = getUpstreamUrl(req, env);
        const proxyUrl = getProxyUrl(req, env);
        const method = String(req.method || 'GET').toUpperCase();
        const body = BODYLESS_METHODS.has(method) ? undefined : req;
        const upstream = await fetch(upstreamUrl, {
            method,
            headers: getForwardHeaders(req, proxyUrl, secretKey),
            body,
            signal: controller.signal,
            redirect: 'manual',
            ...(body ? { duplex: 'half' } : {}),
        });
        clearTimeout(timer);

        res.statusCode = upstream.status;
        copyResponseHeaders(res, upstream, upstreamUrl, proxyUrl);
        if (method === 'HEAD' || !upstream.body) {
            res.end();
            return;
        }
        await pipeline(Readable.fromWeb(upstream.body), res);
    } catch {
        if (res.headersSent || res.destroyed) return;
        res.statusCode = 502;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ error: 'CLERK_PROXY_UPSTREAM_ERROR' }));
    } finally {
        clearTimeout(timer);
    }
};

export default handleClerkProxy;
