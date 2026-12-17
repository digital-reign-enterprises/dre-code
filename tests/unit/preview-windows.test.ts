import { describe, expect, it } from 'vitest'
import { computePopoutBounds, previewPopoutTitle } from '../../src/main/services/preview-windows'

describe('preview-windows helpers', () => {
  it('places the pop-out window centered on a secondary display when multiple monitors exist', () => {
    const displays = [
      { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
      { id: 2, workArea: { x: 1920, y: 0, width: 1920, height: 1040 } }
    ]
    const bounds = computePopoutBounds(displays, { x: 100, y: 80, width: 1380, height: 880 })
    expect(bounds).toEqual({ x: 2320, y: 130, width: 1120, height: 780 })
  })

  it('chooses the first monitor when the main window is on the second monitor', () => {
    const displays = [
      { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
      { id: 2, workArea: { x: 1920, y: 0, width: 1920, height: 1040 } }
    ]
    const bounds = computePopoutBounds(displays, { x: 2050, y: 60, width: 1380, height: 880 })
    expect(bounds).toEqual({ x: 400, y: 130, width: 1120, height: 780 })
  })

  it('offsets from mainBounds and clamps inside single-display workArea', () => {
    const displays = [{ id: 1, workArea: { x: 0, y: 0, width: 1400, height: 860 } }]
    const bounds = computePopoutBounds(displays, { x: 500, y: 300, width: 1200, height: 760 })
    expect(bounds.width).toBe(1120)
    expect(bounds.height).toBe(780)
    expect(bounds.x).toBe(280)
    expect(bounds.y).toBe(80)
  })

  it('clamps pop-out size on small displays and handles null mainBounds', () => {
    const displays = [{ id: 1, workArea: { x: 0, y: 0, width: 900, height: 600 } }]
    const bounds = computePopoutBounds(displays, null)
    expect(bounds).toEqual({ x: 20, y: 20, width: 860, height: 560 })
  })

  it('formats concise pop-out window titles', () => {
    expect(previewPopoutTitle('index.html')).toBe('Live Preview — index.html — DRE Code')
    expect(previewPopoutTitle('http://localhost:5173/')).toBe('Live Preview — localhost:5173 — DRE Code')
    expect(previewPopoutTitle('')).toBe('Live Preview — DRE Code')
  })
})
