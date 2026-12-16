import { expect, test } from '@playwright/test';

// Clerk, the API and Stripe are all mocked: no request leaves the machine.
const CLERK_STUB = `(() => {
  const user = { id: 'user_1', firstName: 'Test', imageUrl: '', hasImage: true, externalAccounts: [] };
  const lastActiveToken = { jwt: { claims: { sub: user.id, sid: 'sess_1' } } };
  const session = { id: 'sess_1', status: 'active', user, lastActiveToken, getToken: async () => 'test-token' };
  const resources = { client: { sessions: [session], signedInSessions: [session] }, session, user, organization: null };
  const noop = () => {};
  window.Clerk = new Proxy({
    ...resources, telemetry: undefined, loaded: false, status: 'ready', isSignedIn: true, version: '6.0.0',
    __internal_lastEmittedResources: resources,
    async load() { this.loaded = true; },
    addListener(listener) { listener(resources); return noop; },
    on(event, listener) { if (event === 'status') listener('ready'); }, off: noop,
  }, { get: (target, key) => (key in target ? target[key] : key === 'then' ? undefined : noop) });
})();`;

const futureIso = (minutes) => new Date(Date.now() + minutes * 60_000).toISOString();
const movie = { _id: '100', id: 100, title: 'Nitro Night', poster_path: '/poster.jpg', runtime: 120, vote_average: 8 };
const show = { _id: 'a'.repeat(24), hall: 'Hall 1', showDateTime: futureIso(600), showPrice: 10, movie };
const booking = (index, extra = {}) => ({
  _id: String(index).padStart(24, '0'),
  amount: 20,
  bookedSeats: ['A1'],
  isPaid: false,
  status: 'pending',
  holdExpiresAt: futureIso(30),
  createdAt: new Date(Date.UTC(2026, 0, 1) - index * 60_000).toISOString(),
  show,
  user: { name: `Guest ${index}` },
  ...extra,
});
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const paged = (key, rows) => (url) => {
  const page = Number(url.searchParams.get('page') || 1);
  const limit = Number(url.searchParams.get('limit') || 100);
  return json({
    success: true,
    [key]: rows.slice((page - 1) * limit, page * limit),
    pagination: { page, limit, totalItems: rows.length, hasNextPage: page * limit < rows.length },
  });
};

/** `handlers` maps "METHOD /path" to a Playwright fulfil body, or a function returning one. */
const mockApp = async (page, handlers = {}) => {
  const calls = [];
  await page.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
  await page.route('**/npm/@clerk/clerk-js@*/**', (route) => route.fulfill({
    contentType: 'text/javascript', headers: { 'access-control-allow-origin': '*' }, body: CLERK_STUB,
  }));
  await page.route('**/npm/@clerk/ui@*/**', (route) => route.fulfill({
    contentType: 'text/javascript',
    headers: { 'access-control-allow-origin': '*' },
    body: 'window.__internal_ClerkUICtor = function ClerkUI() {};',
  }));
  await page.route('https://checkout.stripe.com/**', (route) => route.fulfill({
    contentType: 'text/html', body: '<title>Stripe Checkout</title>',
  }));
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const key = `${request.method()} ${url.pathname}`;
    calls.push(key);
    const handler = handlers[key] ?? (url.pathname === '/api/admin/is-admin'
      ? json({ success: true, isAdmin: true })
      : json({ success: true, data: { results: [] } }));
    return route.fulfill(await (typeof handler === 'function' ? handler(url, calls) : handler));
  });
  return { count: (key) => calls.filter((call) => call === key).length };
};

const MY_BOOKINGS = 'GET /api/booking/my-bookings';
const PAY_NOW = 'POST /api/booking/pay-now';
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

test.describe('My Bookings', () => {
  // A second pay-now kills the first Stripe session, which the browser may already be opening.
  test('a double click on Pay Now starts one checkout', async ({ page }) => {
    const api = await mockApp(page, {
      [MY_BOOKINGS]: paged('bookings', [booking(1)]),
      [PAY_NOW]: async () => {
        await wait(300);
        return json({ success: true, url: 'https://checkout.stripe.com/c/pay/cs_test_1' });
      },
    });
    await page.goto('/my-bookings');
    await page.getByRole('button', { name: 'Pay Now' }).dblclick();
    await wait(200);
    expect(api.count(PAY_NOW)).toBe(1);
    await page.waitForURL('https://checkout.stripe.com/**');
  });

  // success_url of every Stripe session (server/services/stripeService.js).
  test('a completed payment returns to My Bookings', async ({ page }) => {
    await mockApp(page, { [MY_BOOKINGS]: paged('bookings', [booking(1, { isPaid: true, status: 'paid' })]) });
    await page.goto('/loading/my-bookings');
    await expect(page.getByRole('heading', { name: 'My Bookings' })).toBeVisible();
    await expect(page.getByText('✓ Paid')).toBeVisible();
  });

  test('a failed load is reported, not shown as an empty history', async ({ page }) => {
    let fail = true;
    await mockApp(page, {
      [MY_BOOKINGS]: (url) => (fail
        ? json({ success: false, code: 'DATABASE_UNAVAILABLE', message: 'Database temporarily unavailable. Please retry.' }, 503)
        : paged('bookings', [booking(1)])(url)),
    });
    await page.goto('/my-bookings');
    await expect(page.getByRole('alert').filter({ hasText: 'could not load your bookings' })).toBeVisible();
    await expect(page.getByText("You haven't booked any movies yet.")).toHaveCount(0);
    fail = false;
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('heading', { name: 'Nitro Night' })).toBeVisible();
  });

  test('bookings past the first page can be reached', async ({ page }) => {
    const rows = Array.from({ length: 101 }, (_, index) => booking(index, { isPaid: true, status: 'paid' }));
    rows[100].show = { ...show, movie: { ...movie, title: 'The Oldest Ticket' } };
    await mockApp(page, { [MY_BOOKINGS]: paged('bookings', rows) });
    await page.goto('/my-bookings');
    await page.getByRole('button', { name: 'Load more' }).click();
    await expect(page.getByRole('heading', { name: 'The Oldest Ticket' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Load more' })).toHaveCount(0);
  });

  test('a hold the server calls expired stops offering payment', async ({ page }) => {
    let expired = false;
    await mockApp(page, {
      [MY_BOOKINGS]: (url) => paged('bookings', [booking(1, expired ? { status: 'expired' } : {})])(url),
      [PAY_NOW]: () => {
        expired = true;
        return json({ success: false, code: 'BOOKING_EXPIRED', message: 'The seat hold expired. Please book again.' }, 410);
      },
    });
    await page.goto('/my-bookings');
    await page.getByRole('button', { name: 'Pay Now' }).click();
    await expect(page.getByText('The seat hold expired. Please book again.')).toBeVisible();
    await expect(page.getByText('Expired', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Pay Now' })).toHaveCount(0);
  });

  test('returning from Stripe through the back cache can pay again', async ({ page }) => {
    const api = await mockApp(page, {
      [MY_BOOKINGS]: paged('bookings', [booking(1)]),
      [PAY_NOW]: json({ success: true, url: 'https://checkout.stripe.com/c/pay/cs_test_1' }),
    });
    await page.goto('/my-bookings');
    // A 204 cancels the navigation, which leaves the page as the back cache would restore it.
    await page.route('https://checkout.stripe.com/**', (route) => route.fulfill({ status: 204 }));
    await page.getByRole('button', { name: 'Pay Now' }).click();
    await expect.poll(() => api.count(PAY_NOW)).toBe(1);
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await page.getByRole('button', { name: 'Pay Now' }).click({ timeout: 3000 });
    await expect.poll(() => api.count(PAY_NOW)).toBe(2);
  });
});

test.describe('Seat selection', () => {
  const date = show.showDateTime.slice(0, 10);
  const seatPage = {
    'GET /api/show/100': json({
      success: true, movie, dateTime: { [date]: [{ showId: show._id, time: show.showDateTime, hall: 'Hall 1', price: 10 }] },
    }),
  };
  const chooseShow = async (page) => {
    await page.goto(`/movies/100/${date}`);
    await page.getByRole('button', { name: /Hall 1/ }).click();
    await page.getByRole('button', { name: /\d:\d\d/ }).first().click();
  };
  const checkout = (page) => page.getByRole('button', { name: 'Proceed to Checkout' });

  // A taken seat is disabled, so it could not be deselected and every checkout failed.
  test('a chosen seat that somebody else takes is dropped from the selection', async ({ page }) => {
    let occupied = [];
    await mockApp(page, { ...seatPage, [`GET /api/booking/seat/${show._id}`]: () => json({ success: true, occupiedSeats: occupied }) });
    await chooseShow(page);
    await page.locator('[data-seat="C1"]').click();
    await page.locator('[data-seat="C2"]').click();
    await expect(page.getByText('2 seats selected')).toBeVisible();
    occupied = ['C1'];
    await expect(page.locator('[data-seat="C1"]')).toBeDisabled({ timeout: 8000 });
    await expect(page.getByText('1 seat selected')).toBeVisible();
    await expect(page.getByText(/no longer available/)).toBeVisible();
  });

  test('the checkout button stays off while the browser opens Stripe', async ({ page }) => {
    const CREATE = 'POST /api/booking/create';
    const api = await mockApp(page, {
      ...seatPage,
      [`GET /api/booking/seat/${show._id}`]: json({ success: true, occupiedSeats: [] }),
      [CREATE]: json({ success: true, url: 'https://checkout.stripe.com/c/pay/cs_test_1' }, 201),
    });
    // A 204 cancels the navigation, so the page can be checked after the redirect began.
    await page.route('https://checkout.stripe.com/**', (route) => route.fulfill({ status: 204 }));
    await chooseShow(page);
    await page.locator('[data-seat="C1"]').click();
    await checkout(page).click();
    await expect.poll(() => api.count(CREATE)).toBe(1);
    await wait(300);
    await expect(page.getByRole('button', { name: 'Holding seats...' })).toBeDisabled();
    // The browser's back cache brings the same page back, and it must work again.
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await expect(checkout(page)).toBeEnabled();
  });
});

test.describe('Admin', () => {
  for (const [path, endpoint, key, rows, last] of [
    ['list-bookings', 'GET /api/admin/all-bookings', 'bookings', Array.from({ length: 101 }, (_, i) => booking(i)), 'Guest 100'],
    ['list-shows', 'GET /api/admin/all-shows', 'shows', Array.from({ length: 101 }, (_, i) => ({
      ...show, _id: String(i).padStart(24, 'b'), occupiedSeats: {}, movie: { ...movie, title: `Show ${i}` },
    })), 'Show 100'],
  ]) {
    test(`${path} reaches the rows past the first page`, async ({ page }) => {
      await mockApp(page, { [endpoint]: paged(key, rows) });
      await page.goto(`/admin/${path}`);
      await page.getByRole('button', { name: 'Load more' }).click();
      await expect(page.getByRole('cell', { name: last, exact: true })).toBeVisible();
    });
  }

  test('an unavailable admin check is not reported as a missing permission', async ({ page }) => {
    await mockApp(page, {
      'GET /api/admin/is-admin': json({
        success: false, code: 'AUTH_UNAVAILABLE', message: 'Admin access cannot be checked right now. Please try again.',
      }, 503),
    });
    await page.goto('/admin');
    await expect(page.getByText('Admin access cannot be checked right now. Please try again.')).toBeVisible();
    await expect(page.getByText('You are not authorized to access the admin dashboard')).toHaveCount(0);
  });
});
