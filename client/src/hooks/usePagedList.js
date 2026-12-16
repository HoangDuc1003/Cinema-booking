import { useCallback, useEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { useAppContext } from '../context/AppContext';

const PAGE_SIZE = 100; // the most the API returns at once

/**
 * A signed-in user's list that the API returns in pages. `key` names the array
 * in the response. `loadMore` is null once everything has been loaded.
 */
const usePagedList = (url, key) => {
  const { axios, user } = useAppContext();
  const userId = user?.id;
  const [items, setItems] = useState([]);
  const [nextPage, setNextPage] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState('');
  const requestRef = useRef(null);

  const load = useCallback(async (page) => {
    requestRef.current?.abort();
    const { signal } = requestRef.current = new AbortController();
    setIsLoading(true);
    try {
      const { data } = await axios.get(url, { params: { page, limit: PAGE_SIZE }, signal });
      if (signal.aborted) return;
      if (!data.success) throw new Error(data.message);
      const rows = data[key] || [];
      // A row added since the last page was read shifts the next one, so skip repeats.
      setItems((current) => (page === 1 ? rows : [
        ...current,
        ...rows.filter((row) => !current.some((item) => item._id === row._id)),
      ]));
      setNextPage(data.pagination?.hasNextPage ? page + 1 : null);
      setError('');
    } catch (requestError) {
      if (signal.aborted) return;
      const message = requestError.response?.data?.message || requestError.message;
      setError(message);
      toast.error(message);
    } finally {
      if (!signal.aborted) setIsLoading(false);
    }
  }, [axios, url, key]);

  const reload = useCallback(() => load(1), [load]);

  useEffect(() => {
    if (!userId) return undefined;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    reload();
    return () => requestRef.current?.abort();
  }, [userId, reload]);

  return {
    items,
    setItems,
    error,
    isLoading: Boolean(userId) && isLoading,
    reload,
    loadMore: nextPage && (() => load(nextPage)),
  };
};

export default usePagedList;
