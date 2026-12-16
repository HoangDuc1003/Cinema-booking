import test from 'node:test';
import assert from 'node:assert/strict';
import { pageWindow, toPagination } from '../core/pagination.js';
import { paginationQuery } from '../middleware/validate.js';

test('pagination reports pages and neighbours', () => {
    assert.deepEqual(toPagination({ page: 2, limit: 20 }, 45), {
        page: 2, limit: 20, totalItems: 45, totalPages: 3, hasNextPage: true, hasPreviousPage: true,
    });
    assert.equal(toPagination({ page: 1, limit: 20 }, 0).totalPages, 1);
    assert.deepEqual(pageWindow({ page: 3, limit: 20 }), { skip: 40, limit: 20 });
});

test('pagination query applies defaults and refuses oversized pages', () => {
    const schema = paginationQuery({ defaultLimit: 20, maxLimit: 100 });
    assert.deepEqual(schema.parse({}), { page: 1, limit: 20 });
    assert.deepEqual(schema.parse({ page: '2', limit: '50' }), { page: 2, limit: 50 });
    assert.equal(schema.safeParse({ limit: '1000' }).success, false);
    assert.equal(schema.safeParse({ page: '0' }).success, false);
    assert.equal(schema.safeParse({ page: { $gt: '' } }).success, false);
    for (const value of [['2'], ['2', '3'], true, '1e2', '0x10', ' 2 ', NaN]) {
        assert.equal(schema.safeParse({ limit: value }).success, false);
        assert.equal(schema.safeParse({ page: value }).success, false);
    }
});
