import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateBookingAmount, canExtendHold, normalizeSeats, occupiedSeatSet } from '../services/seatService.js';

test('normalizeSeats normalizes, sorts, and rejects duplicates', () => {
    assert.deepEqual(normalizeSeats(['j10', 'A2', 'c1']), ['A2', 'C1', 'J10']);
    assert.throws(() => normalizeSeats(['A1', 'a1']), /Duplicate seats/);
});

test('normalizeSeats treats zero-padded seats as the same seat', () => {
    assert.deepEqual(normalizeSeats(['A01', 'c09']), ['A1', 'C9']);
    assert.throws(() => normalizeSeats(['A1', 'A01']), /Duplicate seats/);
    assert.throws(() => normalizeSeats(['A00']), /Invalid seat/);
    assert.throws(() => normalizeSeats([['A1']]), /Invalid seat/);
});

test('occupiedSeatSet reads old spellings and survives keys outside the layout', () => {
    assert.deepEqual([...occupiedSeatSet({ occupiedSeats: { A01: 'u', h2: 'u', 'VIP-1': 'u' } })], ['A1', 'H2', 'VIP-1']);
    assert.equal(occupiedSeatSet({}).size, 0);
});

test('canExtendHold stops renewals past the total hold limit', () => {
    const createdAt = new Date('2030-01-01T00:00:00.000Z');
    const options = { holdSeconds: 1860, maxHoldSeconds: 7200 };
    assert.equal(canExtendHold(createdAt, { ...options, now: createdAt.getTime() + 60_000 }), true);
    assert.equal(canExtendHold(createdAt, { ...options, now: createdAt.getTime() + 5340_000 }), true);
    assert.equal(canExtendHold(createdAt, { ...options, now: createdAt.getTime() + 5341_000 }), false);
    assert.equal(canExtendHold(undefined, options), true);
});

test('normalizeSeats enforces the real seat layout and booking limit', () => {
    assert.throws(() => normalizeSeats(['A10']), /Invalid seat/);
    assert.throws(() => normalizeSeats(['K1']), /Invalid seat/);
    assert.throws(
        () => normalizeSeats(['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7', 'C8', 'C9']),
        /at most 8 seats/,
    );
});

test('calculateBookingAmount applies server-side seat multipliers', () => {
    assert.equal(calculateBookingAmount(10, ['A1', 'C1', 'H1']), 45);
    assert.equal(calculateBookingAmount(12.5, ['B2', 'J18']), 37.5);
});
