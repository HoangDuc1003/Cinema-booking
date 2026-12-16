import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { Readable, Writable } from 'node:stream';
import { setImmediate } from 'node:timers';
import handleClerkProxy from '../api/clerk-proxy.js';

const createRequest = ({ method = 'GET', url, headers = {}, body = '' }) => {
  const request = Readable.from(body ? [Buffer.from(body)] : []);
  request.method = method;
  request.url = url;
  request.headers = headers;
  return request;
};

const createResponse = () => {
  const chunks = [];
  const response = new Writable({
    write(chunk, encoding, callback) {
      chunks.push(Buffer.from(chunk, encoding));
      callback();
    },
  });
  response.headers = {};
  response.setHeader = (name, value) => {
    response.headers[name.toLowerCase()] = value;
  };
  response.getBody = () => Buffer.concat(chunks).toString('utf8');
  return response;
};

test('Clerk proxy forwards the request and rewrites upstream redirects', async () => {
  const originalFetch = globalThis.fetch;
  let captured;
  globalThis.fetch = async (url, options) => {
    captured = {
      url: String(url),
      method: options.method,
      proxyUrl: options.headers.get('Clerk-Proxy-Url'),
      secretKey: options.headers.get('Clerk-Secret-Key'),
      forwardedFor: options.headers.get('X-Forwarded-For'),
      cookie: options.headers.get('cookie'),
      body: options.body ? await new Response(options.body).text() : '',
    };
    return new Response('redirected', {
      status: 307,
      headers: {
        location: 'https://frontend-api.clerk.dev/sessions/continue?next=1',
        'set-cookie': 'session=abc; Path=/; Secure',
      },
    });
  };

  try {
    const request = createRequest({
      method: 'POST',
      url: '/api/clerk-proxy?_clerk_path=%2Fsessions&mode=redirect',
      headers: {
        host: 'nitrocine.vercel.app',
        cookie: 'foo=bar',
        'x-vercel-forwarded-for': '203.0.113.5, 10.0.0.1',
        'content-type': 'application/json',
      },
      body: '{"test":true}',
    });
    const response = createResponse();
    const finished = new Promise((resolve) => response.once('finish', resolve));

    await handleClerkProxy(request, response, {
      CLERK_SECRET_KEY: 'server_fixture_only',
      CLERK_PROXY_URL: 'https://nitrocine.vercel.app/__clerk',
      CLERK_FAPI: 'https://frontend-api.clerk.dev',
    });
    await finished;

    assert.deepEqual(captured, {
      url: 'https://frontend-api.clerk.dev/sessions?mode=redirect',
      method: 'POST',
      proxyUrl: 'https://nitrocine.vercel.app/__clerk',
      secretKey: 'server_fixture_only',
      forwardedFor: '203.0.113.5',
      cookie: 'foo=bar',
      body: '{"test":true}',
    });
    assert.equal(response.statusCode, 307);
    assert.equal(
      response.headers.location,
      'https://nitrocine.vercel.app/__clerk/sessions/continue?next=1',
    );
    assert.match(response.getBody(), /redirected/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Clerk proxy fails closed when its server-only secret is missing', async () => {
  const request = createRequest({ url: '/api/clerk-proxy?_clerk_path=%2Fhealth' });
  const response = createResponse();
  const finished = new Promise((resolve) => response.once('finish', resolve));

  await handleClerkProxy(request, response, {});
  await finished;

  assert.equal(response.statusCode, 500);
  assert.equal(response.getBody(), '{"error":"CLERK_PROXY_NOT_CONFIGURED"}');
});

test('Clerk proxy refuses an insecure upstream and unsafe redirects', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, options) => {
    assert.equal(options.redirect, 'manual');
    assert.ok(options.signal instanceof AbortSignal);
    return new Response(null, { status: 302, headers: { location: 'javascript:invalid' } });
  });
  for (const CLERK_FAPI of ['http://example.test', 'https://frontend-api.clerk.dev']) {
    const req = createRequest({ url: '/api/clerk-proxy', headers: { host: 'nitrocine.vercel.app' } });
    const res = createResponse();
    await handleClerkProxy(req, res, { CLERK_SECRET_KEY: 'fixture', CLERK_FAPI });
    assert.equal(res.statusCode, 502);
    assert.equal(res.headers.location, undefined);
  }
  assert.equal(fetch.mock.callCount(), 1);
});

test('Clerk proxy limits the wait for Clerk, not a slow download of its response', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), ms);
    return controller.signal;
  });
  const env = { CLERK_SECRET_KEY: 'fixture' };
  const request = () => createRequest({ url: '/api/clerk-proxy', headers: { host: 'nitrocine.vercel.app' } });
  const settle = () => new Promise((resolve) => { setImmediate(resolve); });

  let body;
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
    const stream = new ReadableStream({ start(controller) { body = controller; } });
    signal.addEventListener('abort', () => body.error(signal.reason));
    return new Response(stream, { headers: { 'content-type': 'text/javascript' } });
  });
  const slow = createResponse();
  const download = handleClerkProxy(request(), slow, env);
  await settle();
  body.enqueue(new TextEncoder().encode('first,'));
  await settle();
  t.mock.timers.tick(20_000);
  await settle();
  if (slow.destroyed) assert.fail('the download was cut off after the headers had been sent');
  body.enqueue(new TextEncoder().encode('last'));
  body.close();
  await download;
  assert.equal(slow.getBody(), 'first,last');

  fetch.mock.mockImplementation((_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason));
  }));
  const silent = createResponse();
  const unanswered = handleClerkProxy(request(), silent, env);
  await settle();
  t.mock.timers.tick(15_000);
  await unanswered;
  assert.equal(silent.statusCode, 502);
});

test('Clerk proxy drops stale compression headers while preserving JSON, cookies, and redirects', async () => {
  const originalFetch = globalThis.fetch;

  try {
    for (const encoding of ['gzip', 'br']) {
      globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, encoding }), {
        status: 307,
        headers: {
          'content-type': 'application/json',
          'content-encoding': encoding,
          'content-length': '999',
          location: 'https://frontend-api.clerk.dev/v1/environment?next=1',
          'set-cookie': 'session=proxy-cookie; Path=/; Secure',
        },
      });

      const request = createRequest({
        url: '/api/clerk-proxy?_clerk_path=%2Fv1%2Fenvironment',
        headers: { host: 'nitrocine.vercel.app' },
      });
      const response = createResponse();
      const finished = new Promise((resolve) => response.once('finish', resolve));

      await handleClerkProxy(request, response, {
        CLERK_SECRET_KEY: 'server_fixture_only',
        CLERK_PROXY_URL: 'https://nitrocine.vercel.app/__clerk',
        CLERK_FAPI: 'https://frontend-api.clerk.dev',
      });
      await finished;

      assert.equal(response.statusCode, 307);
      assert.equal(response.headers['content-encoding'], undefined);
      assert.equal(response.headers['content-length'], undefined);
      assert.equal(response.headers['content-type'], 'application/json');
      assert.deepEqual(response.headers['set-cookie'], ['session=proxy-cookie; Path=/; Secure']);
      assert.equal(
        response.headers.location,
        'https://nitrocine.vercel.app/__clerk/v1/environment?next=1',
      );
      assert.deepEqual(JSON.parse(response.getBody()), { ok: true, encoding });
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});
