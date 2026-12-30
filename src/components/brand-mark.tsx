export function BrandMark({ className = "h-28 w-28" }: { className?: string }) {
  return (
    <svg viewBox="0 0 120 120" className={className} aria-hidden="true">
      <rect x="8" y="52" width="104" height="54" rx="16" fill="#FFFEFB" stroke="#E4D8C8" strokeWidth="2" />
      <path d="M24 52 L40 24 H80 L96 52 Z" fill="#A94828" />
      <rect x="54" y="68" width="28" height="38" rx="6" fill="#FAF7F0" stroke="#30221C" strokeWidth="2" />
      <circle cx="60" cy="44" r="8" fill="#EAB759" />
      <path d="M28 80 H44 V92 H28 Z" fill="#FAF7F0" stroke="#30221C" strokeWidth="2" />
      <path d="M76 80 H92 V92 H76 Z" fill="#FAF7F0" stroke="#30221C" strokeWidth="2" />
    </svg>
  );
}