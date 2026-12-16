import React from 'react'
import useEdgeSwipeGuard from '../../hooks/useEdgeSwipeGuard';
import Loading from '../../components/Loading';
import Title from '../../components/admin/Title';
import { dateFormat } from '../../lib/dateFormat';
import BlurCircle from '../../components/BlurCircle';
import LoadMoreButton from '../../components/LoadMoreButton';
import usePagedList from '../../hooks/usePagedList';

const ListShows = () => {
  // Wide table/poster row: a swipe at either end must not go back/forward in history.
  const guardScroller = useEdgeSwipeGuard();
  const currency = import.meta.env.VITE_CURRENCY
  const { items: shows, isLoading, loadMore } = usePagedList('/api/admin/all-shows', 'shows');

  return !isLoading || shows.length ? (
    <>
      <Title text1="List " text2="Shows" />
      <div className='relative flex flex-wrap gap-4 mt-6'>
        <BlurCircle top="-100px" left='0'/>
        <BlurCircle top="200px" right='0'/>
        <BlurCircle top="500px" left='0'/>
        <BlurCircle bottom="0" right='0'/>
      <div ref={guardScroller} className='max-w-4xl mt-6 overflow-auto w-full'>
        <table className='w-full border-collapse rounded-md overflow-hidden text-nowrap'>
          <thead>
            <tr className='bg-primary/20 text-left text-white'>
              <th className='p-2 font-medium pl-5'>Movie Name</th>
              <th className='p-2 font-medium '>Show Time</th>
              <th className='p-2 font-medium '>Total Bookings</th>
              <th className='p-2 font-medium pr-5'>Earnings</th>
            </tr>
          </thead>
          <tbody className='text-sm font-light'>
            {shows.filter(s => s.movie).map((show,index)=>(
              <tr key={index} className='border-b border-primary/10 bg-primary/5 even:bg-primary/10'>
                  <td className='p-2 min-w-45 pl-5'>{show.movie.title}</td>
                  <td className='p-2'>{dateFormat(show.showDateTime)}</td>
                  <td className='p-2'>{Object.keys(show.occupiedSeats).length}</td>
                  <td className='p-2'>{currency}{Object.keys(show.occupiedSeats).length*show.showPrice}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <LoadMoreButton onClick={loadMore} disabled={isLoading} />
      </div>
      </div>
    </>
  ) : <Loading />
}

export default ListShows
