import { useRef, useState } from 'react'

/** A vertical drag strip. `onResize` gets the horizontal distance moved since the drag began. */
export function ResizeHandle({
  onStart,
  onResize,
  label
}: {
  onStart: () => void
  onResize: (deltaX: number) => void
  label: string
}) {
  const [dragging, setDragging] = useState(false)
  const origin = useRef(0)

  return (
    <div
      className={dragging ? 'resize-handle is-dragging' : 'resize-handle'}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId)
        origin.current = event.clientX
        setDragging(true)
        onStart()
      }}
      onPointerMove={(event) => {
        if (dragging) onResize(event.clientX - origin.current)
      }}
      onPointerUp={(event) => {
        event.currentTarget.releasePointerCapture(event.pointerId)
        setDragging(false)
      }}
      onPointerCancel={() => setDragging(false)}
    />
  )
}
