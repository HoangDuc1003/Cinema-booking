import type { Request, Response } from 'express';

export interface ApiMeta {
    requestId: string;
    timestamp: string;
}

export type ApiResponse<T> =
    | { success: true; data: T; meta: ApiMeta }
    | { success: false; error: { code: string; message: string; details?: unknown }; meta: ApiMeta };

export type ApiRequest<Body = unknown, Params = Record<string, string>,
    Query = Record<string, unknown>, Result = unknown> =
    Request<Params, ApiResponse<Result>, Body, Query>;
export type TypedResponse<T> = Response<ApiResponse<T>>;

export interface Page {
    page: number;
    limit: number;
}
export interface PaginatedResult<T> {
    items: T[];
    pagination: Page & {
        totalItems: number;
        totalPages: number;
        hasNextPage: boolean;
        hasPreviousPage: boolean;
    };
}
export type PaginatedResponse<T> = ApiResponse<PaginatedResult<T>>;
export type ListQuery<Filter, Sort extends string> = Filter & Partial<Page> & {
    search?: string;
    sortBy?: Sort;
    sortOrder?: 'asc' | 'desc';
};
