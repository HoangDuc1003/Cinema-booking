import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const { headers } = JSON.parse(await readFile(new URL('../vercel.json', import.meta.url), 'utf8'));
const { source, headers: rules } = headers[0];
const header = (name) => rules.find((rule) => rule.key === name)?.value;
const directives = (policy = '') => new Map(policy.split(';').map((part) => {
  const [name, ...sources] = part.trim().split(/\s+/);
  return [name, sources];
}));

test('every page refuses framing, plugins, foreign <base> and MIME sniffing', () => {
  assert.equal(source, '/(.*)');
  const enforced = directives(header('Content-Security-Policy'));
  assert.deepEqual(enforced.get('frame-ancestors'), ["'none'"]);
  assert.deepEqual(enforced.get('object-src'), ["'none'"]);
  assert.deepEqual(enforced.get('base-uri'), ["'self'"]);
  assert.equal(header('X-Content-Type-Options'), 'nosniff');
  assert.equal(header('Referrer-Policy'), 'strict-origin-when-cross-origin');
});

// clerk-js is downloaded at run time, so no offline test can prove that a fetch
// policy leaves sign-in working. Enforce these only after a real sign-in, sign-up
// and Google login on the deployed site log no report-only violation.
test('directives that could block Clerk sign-in are report-only until proven live', () => {
  const enforced = directives(header('Content-Security-Policy'));
  for (const name of ['default-src', 'script-src', 'style-src', 'connect-src', 'worker-src', 'frame-src']) {
    assert.ok(!enforced.has(name), `${name} is enforced`);
  }
});

// https://clerk.com/docs/guides/secure/best-practices/csp-headers
test('the report-only policy allows what Clerk documents and no inline script', () => {
  const policy = directives(header('Content-Security-Policy-Report-Only'));
  const allows = (name, ...sources) => sources.forEach((value) => {
    assert.ok(policy.get(name)?.includes(value), `${name} lacks ${value}`);
  });
  allows('script-src', "'self'", 'https://challenges.cloudflare.com', 'https://*.clerk.com');
  allows('connect-src', "'self'", 'https:');
  allows('img-src', 'https:');
  allows('worker-src', "'self'", 'blob:');
  allows('style-src', "'unsafe-inline'");
  allows('frame-src', 'https://challenges.cloudflare.com', 'https://*.clerk.com', 'https://www.youtube-nocookie.com');
  assert.ok(!policy.get('script-src').some((value) => /unsafe|^https:$|^\*$/.test(value)));
});
