// A stack begins with the message, so only the first frame after it is safe.
const placeOf = ({ stack, message }) => String(stack || '').split(message || '\0').at(-1)
    .match(/^\s+at (.+)/m)?.[1];

// Log identifiers and stable codes only. Provider messages, transport objects,
// request bodies, headers and URLs can all contain credentials.
export const logFailure = (event, error, { requestId, status, method, code = error?.code } = {}) => {
    const errorCode = Number.isSafeInteger(code) || (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code))
        ? code
        : 'UNKNOWN';
    const errorName = /^[A-Z][A-Za-z]{1,63}$/.test(error?.name) ? error.name : undefined;
    const at = error && !(status < 500) ? placeOf(error) : undefined;
    console.error(JSON.stringify({ event, requestId, status, method, errorCode, errorName, at }));
};
