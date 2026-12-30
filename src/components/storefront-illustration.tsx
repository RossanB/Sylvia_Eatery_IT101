export function StorefrontIllustration({ className = "h-28 w-full" }: { className?: string }) {
  return (
    <svg viewBox="0 0 320 168" className={className} role="img" aria-label="Sylvia's Eatery storefront">
      <rect x="0" y="0" width="320" height="168" rx="24" fill="#F4E6D4" />
      <circle cx="268" cy="36" r="18" fill="#EAB759" />
      <path d="M0 128 H320 V168 H0 Z" fill="#E7D3BE" />
      <rect x="36" y="58" width="248" height="78" rx="10" fill="#FFFEFB" stroke="#30221C" strokeWidth="2" />
      <path d="M28 62 L52 28 H268 L292 62 Z" fill="#A94828" />
      <path d="M52 28 H84 L72 62 H40 Z" fill="#C45A34" />
      <path d="M116 28 H148 L136 62 H104 Z" fill="#C45A34" />
      <path d="M180 28 H212 L200 62 H168 Z" fill="#C45A34" />
      <path d="M244 28 H268 L280 62 H256 Z" fill="#C45A34" />
      <rect x="58" y="78" width="52" height="36" rx="4" fill="#FAF7F0" stroke="#30221C" strokeWidth="1.5" />
      <rect x="210" y="78" width="52" height="36" rx="4" fill="#FAF7F0" stroke="#30221C" strokeWidth="1.5" />
      <rect x="138" y="86" width="44" height="50" rx="6" fill="#FAF7F0" stroke="#30221C" strokeWidth="1.5" />
      <circle cx="172" cy="112" r="2.5" fill="#A94828" />
      <rect x="70" y="86" width="12" height="18" rx="2" fill="#EAB759" />
      <rect x="86" y="90" width="12" height="14" rx="2" fill="#327353" />
      <rect x="222" y="88" width="28" height="8" rx="2" fill="#A94828" />
      <path d="M112 47 H208" stroke="#FAF7F0" strokeWidth="3" strokeLinecap="round" />
      <text x="160" y="51" textAnchor="middle" fill="#FAF7F0" fontSize="13" fontFamily="Georgia, serif">Sylvia&apos;s</text>
    </svg>
  );
}
