import type { ButtonHTMLAttributes, ReactNode } from 'react'

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'default' | 'primary' | 'ghost' | 'danger'
  size?: 'sm' | 'md' | 'lg'
}

export function Button({ variant = 'default', size = 'md', className, type, ...rest }: ButtonProps) {
  const classes = ['btn']
  if (variant !== 'default') classes.push(`btn--${variant}`)
  if (size !== 'md') classes.push(`btn--${size}`)
  if (className) classes.push(className)
  return <button type={type ?? 'button'} className={classes.join(' ')} {...rest} />
}

type IconButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label'> & {
  /** Accessible name; also shown as the tooltip. */
  label: string
  active?: boolean
  size?: 'sm' | 'md'
  children: ReactNode
}

export function IconButton({ label, active, size = 'md', className, type, children, ...rest }: IconButtonProps) {
  const classes = ['icon-btn', 'no-drag']
  if (size === 'sm') classes.push('icon-btn--sm')
  if (active) classes.push('is-active')
  if (className) classes.push(className)
  return (
    <button type={type ?? 'button'} className={classes.join(' ')} aria-label={label} title={label} {...rest}>
      {children}
    </button>
  )
}

export function Switch({
  checked,
  onChange,
  label,
  disabled
}: {
  checked: boolean
  onChange: (next: boolean) => void
  label: string
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      role="switch"
      className="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    />
  )
}

export function Spinner({ className }: { className?: string }) {
  return <span className={className ? `spinner ${className}` : 'spinner'} role="status" aria-label="Working" />
}
