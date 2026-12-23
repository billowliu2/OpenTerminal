/**
 * Inline SVG icon set for the native chat surface. Every glyph paints with
 * `currentColor` so the theme variables own the colour (no literals here).
 */

export interface ChatIconProps {
  size?: number
  className?: string
}

function svgProps(size: number, className?: string): React.SVGProps<SVGSVGElement> {
  return {
    viewBox: '0 0 24 24',
    width: size,
    height: size,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.75,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
    focusable: false,
    ...(className ? { className } : {})
  }
}

export function IconShield({ size = 14, className }: ChatIconProps): React.JSX.Element {
  return (
    <svg {...svgProps(size, className)}>
      <path d="M12 3l7 3v5.5c0 4.3-2.9 7.6-7 9-4.1-1.4-7-4.7-7-9V6l7-3z" />
      <path d="M9.5 11.5l1.8 1.8 3.4-3.6" />
    </svg>
  )
}

export function IconSpark({ size = 14, className }: ChatIconProps): React.JSX.Element {
  return (
    <svg {...svgProps(size, className)}>
      <path d="M12 3v3.2M12 17.8V21M4.8 12H3M21 12h-1.8M6.7 6.7L5.5 5.5M18.5 18.5l-1.2-1.2M6.7 17.3l-1.2 1.2M18.5 5.5l-1.2 1.2" />
      <circle cx="12" cy="12" r="3.2" />
    </svg>
  )
}

export function IconChevronDown({ size = 12, className }: ChatIconProps): React.JSX.Element {
  return (
    <svg {...svgProps(size, className)}>
      <path d="M6 9l6 6 6-6" />
    </svg>
  )
}

export function IconChevronRight({ size = 12, className }: ChatIconProps): React.JSX.Element {
  return (
    <svg {...svgProps(size, className)}>
      <path d="M9 6l6 6-6 6" />
    </svg>
  )
}

export function IconCheck({ size = 12, className }: ChatIconProps): React.JSX.Element {
  return (
    <svg {...svgProps(size, className)}>
      <path d="M5 12.5l4.5 4.5L19 7" />
    </svg>
  )
}

export function IconCopy({ size = 12, className }: ChatIconProps): React.JSX.Element {
  return (
    <svg {...svgProps(size, className)}>
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M15 9V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h3" />
    </svg>
  )
}

export function IconWrap({ size = 12, className }: ChatIconProps): React.JSX.Element {
  return (
    <svg {...svgProps(size, className)}>
      <path d="M4 6h16M4 12h12a3 3 0 1 1 0 6h-3" />
      <path d="M15 15l-2 3 2 3" />
      <path d="M4 18h5" />
    </svg>
  )
}

export function IconFolder({ size = 12, className }: ChatIconProps): React.JSX.Element {
  return (
    <svg {...svgProps(size, className)}>
      <path d="M3.5 7.5a2 2 0 0 1 2-2h3.4l2 2.2h7.6a2 2 0 0 1 2 2v7.8a2 2 0 0 1-2 2H5.5a2 2 0 0 1-2-2V7.5z" />
    </svg>
  )
}

export function IconArrowUp({ size = 16, className }: ChatIconProps): React.JSX.Element {
  return (
    <svg {...svgProps(size, className)}>
      <path d="M12 19V5M6 11l6-6 6 6" />
    </svg>
  )
}

export function IconStop({ size = 14, className }: ChatIconProps): React.JSX.Element {
  return (
    <svg {...svgProps(size, className)}>
      <rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none" />
    </svg>
  )
}

export function IconSearch({ size = 14, className }: ChatIconProps): React.JSX.Element {
  return (
    <svg {...svgProps(size, className)}>
      <circle cx="11" cy="11" r="6" />
      <path d="M16 16l4 4" />
    </svg>
  )
}

export function IconBubble({ size = 24, className }: ChatIconProps): React.JSX.Element {
  return (
    <svg {...svgProps(size, className)}>
      <path d="M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v7A2.5 2.5 0 0 1 17.5 16H9l-5 4V6.5z" />
    </svg>
  )
}

export function IconTerminal({ size = 13, className }: ChatIconProps): React.JSX.Element {
  return (
    <svg {...svgProps(size, className)}>
      <rect x="3" y="4.5" width="18" height="15" rx="2" />
      <path d="M7 9.5l3 2.5-3 2.5M12.5 15h4.5" />
    </svg>
  )
}

export function IconFileText({ size = 13, className }: ChatIconProps): React.JSX.Element {
  return (
    <svg {...svgProps(size, className)}>
      <path d="M6 3.5h7l5 5V20a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1z" />
      <path d="M13 3.5V9h5" />
      <path d="M8.5 13h7M8.5 16.5h5" />
    </svg>
  )
}

export function IconPencil({ size = 13, className }: ChatIconProps): React.JSX.Element {
  return (
    <svg {...svgProps(size, className)}>
      <path d="M4 20l4.2-1 10-10a2.1 2.1 0 0 0-3-3l-10 10L4 20z" />
      <path d="M14.5 5.5l4 4" />
    </svg>
  )
}

export function IconBox({ size = 13, className }: ChatIconProps): React.JSX.Element {
  return (
    <svg {...svgProps(size, className)}>
      <path d="M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3z" />
      <path d="M4 7.5l8 4.5 8-4.5M12 12v9" />
    </svg>
  )
}

export function IconAlert({ size = 14, className }: ChatIconProps): React.JSX.Element {
  return (
    <svg {...svgProps(size, className)}>
      <path d="M12 4l9 16H3l9-16z" />
      <path d="M12 10v4.5M12 17.5v.01" />
    </svg>
  )
}
