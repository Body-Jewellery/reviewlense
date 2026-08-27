/**
 * Tish Lyon monogram: a circle split by a vertical rule, T left, L right.
 * Inline SVG with currentColor so it stays crisp at any size and follows the
 * theme instead of shipping a raster that ignores dark mode.
 */
export default function BrandMark({ size = 25 }: { size?: number }) {
  return (
    <svg className="brand-mark" width={size} height={size} viewBox="0 0 100 100" role="img" aria-label="Tish Lyon">
      <circle cx="50" cy="50" r="45.5" fill="none" stroke="currentColor" strokeWidth="5" />
      <line x1="50" y1="4.5" x2="50" y2="95.5" stroke="currentColor" strokeWidth="5" />
      <text x="29" y="63" textAnchor="middle" fill="currentColor" fontFamily="Georgia, 'Times New Roman', serif" fontSize="38">T</text>
      <text x="71" y="63" textAnchor="middle" fill="currentColor" fontFamily="Georgia, 'Times New Roman', serif" fontSize="38">L</text>
    </svg>
  );
}
