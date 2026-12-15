/** The `pagination` block every paged list returns next to its items. */
export const toPagination = ({ page, limit }, totalItems) => {
    const totalPages = Math.max(Math.ceil(totalItems / limit), 1);
    return { page, limit, totalItems, totalPages, hasNextPage: page < totalPages, hasPreviousPage: page > 1 };
};

/** Skip/limit for a page; callers sort on a unique tie-breaker (`_id`) so pages never overlap. */
export const pageWindow = ({ page, limit }) => ({ skip: (page - 1) * limit, limit });
