// Checkout lives on Stripe's hosted page. Never navigate to arbitrary API data.
// shortcut: a Stripe custom checkout domain is refused, allow it here if the account turns one on.
export const checkoutUrl = (value) => {
  try {
    // Not URL.canParse: Safari 16 lacks it, which would block every payment there.
    const target = new URL(typeof value === 'string' ? value : '');
    if (target.origin === 'https://checkout.stripe.com' && target.protocol === 'https:'
      && !target.username && !target.password) return target.href;
  } catch {
    // Not a URL: refused below, like any other address.
  }
  throw new Error('Invalid checkout link. Please try again from My Bookings.');
};
