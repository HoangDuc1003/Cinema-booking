// Shown under a list from usePagedList while the server still has more rows.
const LoadMoreButton = ({ onClick, disabled }) => onClick && (
  <button
    type="button"
    onClick={onClick}
    disabled={disabled}
    className="relative z-10 mx-auto mt-6 block min-h-11 rounded-md border border-primary/60 px-5 py-2 text-sm font-medium text-primary transition-colors duration-200 hover:bg-primary/10 disabled:cursor-not-allowed disabled:opacity-60"
  >
    {disabled ? 'Loading…' : 'Load more'}
  </button>
);

export default LoadMoreButton;
