// The app mark, drawn like resources/icon.svg: a dark rounded tile, a stroked
// letter D in the accent colour and a small chevron inside it.

// The tile stays dark in both themes, so each paint picks a token per colour scheme
// (light scheme first, dark scheme second).
const TILE = 'light-dark(var(--text-0), var(--bg-3))'
const EDGE = 'light-dark(var(--text-1), var(--border-strong))'
const CHEVRON = 'light-dark(var(--bg-1), var(--text-0))'

export function BrandMark({ size = 20 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="8 8 240 240"
      aria-hidden="true"
      focusable="false"
      style={{ display: 'block', flex: 'none' }}
    >
      <rect x="8" y="8" width="240" height="240" rx="56" style={{ fill: TILE }} />
      <rect x="11" y="11" width="234" height="234" rx="53" fill="none" strokeWidth="6" style={{ stroke: EDGE }} />
      <path
        d="M78 62 h40 a66 66 0 0 1 0 132 h-40 z"
        fill="none"
        strokeWidth="22"
        strokeLinejoin="round"
        style={{ stroke: 'var(--accent)' }}
      />
      <path
        d="M104 106 l24 22 l-24 22"
        fill="none"
        strokeWidth="13"
        strokeLinecap="round"
        strokeLinejoin="round"
        style={{ stroke: CHEVRON }}
      />
    </svg>
  )
}
