// A server-side session has no practical time limit; it remains revocable.
// Keep a finite PostgreSQL timestamp so existing guards and drivers work.
export const PERSISTENT_SESSION_EXPIRY = '9999-12-31T23:59:59.000Z';
// Browsers may cap persistent cookies. Renew this on each successful refresh.
export const REFRESH_COOKIE_MAX_AGE_MS = 400 * 24 * 60 * 60 * 1000;
