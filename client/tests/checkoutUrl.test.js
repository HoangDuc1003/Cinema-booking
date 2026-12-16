import test from 'node:test';
import assert from 'node:assert/strict';
import { checkoutUrl } from '../src/lib/checkoutUrl.js';

test('Checkout navigation preserves hosted Stripe URLs including their fragment', () => {
  const url = 'https://checkout.stripe.com/c/pay/cs_test_example#session';
  assert.equal(checkoutUrl(url), url);
});

test('Checkout navigation rejects unsafe schemes, confusing hosts and malformed responses', () => {
  for (const value of [
    '', undefined, ['https://checkout.stripe.com/'], '//checkout.stripe.com',
    'http://checkout.stripe.com', 'javascript:alert(1)', 'https://checkout.stripe.com.other.test/',
    'https://checkout.stripe.com@other.test/', 'https://customer@checkout.stripe.com/',
    'https://checkout.stripe.com:1234/', 'blob:https://checkout.stripe.com/fixture',
  ]) assert.throws(() => checkoutUrl(value), /Invalid checkout link/);
});

// Safari 16 (a Vite build target) has no URL.canParse; payment must still work there.
test('Checkout navigation works without URL.canParse', (t) => {
  const canParse = URL.canParse;
  URL.canParse = undefined;
  t.after(() => { URL.canParse = canParse; });
  assert.equal(checkoutUrl('https://checkout.stripe.com/c/pay/cs_test_1'), 'https://checkout.stripe.com/c/pay/cs_test_1');
  assert.throws(() => checkoutUrl('not a url'), /Invalid checkout link/);
});
