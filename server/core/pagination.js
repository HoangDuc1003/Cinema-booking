// @ts-check
/** @typedef {import('./contracts.js').Page} Page */

/**
 * @param {Page} window
 * @param {number} totalItems
 * @returns {import('./contracts.js').PaginatedResult<unknown>['pagination']}
 */
export const toPagination = ({ page, limit }, totalItems) => {
    const totalPages = Math.max(Math.ceil(totalItems / limit), 1);
    return { page, limit, totalItems, totalPages, hasNextPage: page < totalPages, hasPreviousPage: page > 1 };
};

/** @param {Page} window */
export const pageWindow = ({ page, limit }) => ({ skip: (page - 1) * limit, limit });
