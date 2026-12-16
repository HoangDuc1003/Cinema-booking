import axios from 'axios';
import { tmdbRequestOptions } from './tmdbConfig.js';

const TMDB_API_BASE_URL = 'https://api.themoviedb.org/3';

const tmdbHeaders = () => ({
    Authorization: `Bearer ${process.env.TMDB_API_KEY || ''}`,
});

export const fetchTmdbJson = async (path, params = {}) => {
    if (!process.env.TMDB_API_KEY) {
        throw Object.assign(new Error('TMDB_API_KEY is not configured'), {
            code: 'INVALID_CONFIGURATION',
            statusCode: 503,
        });
    }

    const { data } = await axios.get(`${TMDB_API_BASE_URL}${path}`, {
        headers: tmdbHeaders(),
        params,
        ...tmdbRequestOptions(),
    });
    return data;
};

export default fetchTmdbJson;
