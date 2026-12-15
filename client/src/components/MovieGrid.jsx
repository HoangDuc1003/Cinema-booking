import React from 'react';
import MovieCard from './MovieCard';
import useScrollReveal from '../hooks/useScrollReveal';

/**
 * @param {Array} movies
 * @param {string} columns
 * @param {boolean} animated
 */
const MovieGrid = ({
  movies = [],
  columns = 'grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5',
  animated = true,
  ctaLabel,
}) => {
  // One trigger for the whole grid: every card rises together, once, when the
  // grid's top edge reaches the viewport. Observing each card made rows rise one
  // after another as the page scrolled. threshold 0 because a tall grid's visible
  // share can stay small even when its first row is fully on screen.
  const { ref, isRevealed } = useScrollReveal({ threshold: 0, rootMargin: '0px 0px -60px 0px' });
  if (!movies?.length) return null;

  return (
    <div ref={ref} className={`catalog-movie-grid grid ${columns} w-full gap-3 sm:gap-6`}>
      {movies.map((movie, index) => (
        <div
          key={movie._id || movie.id || index}
          className={`catalog-grid-item${animated && isRevealed ? ' is-entering' : ''}`}
        >
          <MovieCard movie={movie} ctaLabel={ctaLabel} />
        </div>
      ))}
    </div>
  );
};

export default React.memo(MovieGrid);
