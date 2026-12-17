export default function Icon({ name, size = 16, className }) {
  return (
    <svg aria-hidden="true" width={size} height={size} className={className} viewBox="0 0 24 24"
      fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <use href={`/icons/settings-symbols.svg#${name}`} />
    </svg>
  );
}
