import { Fragment, memo, type ReactNode } from 'react'
import type { DiffHunk } from '@shared/types'
import './DiffView.css'

const MARK = { add: '+', del: '-', context: ' ' } as const

/**
 * A unified diff. Line numbers and +/- markers are drawn from data attributes so
 * that selecting and copying text picks up only the code.
 */
export const DiffView = memo(function DiffView({
  hunks,
  wrap = false,
  maxHeight,
  renderHunkActions
}: {
  hunks: DiffHunk[]
  wrap?: boolean
  maxHeight?: number
  renderHunkActions?: (hunk: DiffHunk, hunkIndex: number) => ReactNode
}) {
  if (hunks.length === 0) return <div className="diff-view diff-view--empty">No changes</div>
  return (
    <div className={wrap ? 'diff-view diff-view--wrap' : 'diff-view'} style={maxHeight ? { maxHeight } : undefined}>
      <table className="diff-view__table">
        <tbody>
          {hunks.map((hunk, hunkIndex) => (
            <Fragment key={hunkIndex}>
              <tr className="diff-view__hunk">
                <td colSpan={4}>
                  <div className="diff-view__hunk-row">
                    <span className="diff-view__hunk-header">{hunk.header}</span>
                    {renderHunkActions ? (
                      <span className="diff-view__hunk-actions">{renderHunkActions(hunk, hunkIndex)}</span>
                    ) : null}
                  </div>
                </td>
              </tr>
              {hunk.lines.map((line, lineIndex) => (
                <tr key={lineIndex} className={`diff-view__line diff-view__line--${line.type}`}>
                  <td className="diff-view__no" data-n={line.oldNo ?? ''} />
                  <td className="diff-view__no" data-n={line.newNo ?? ''} />
                  <td className="diff-view__mark" data-m={MARK[line.type]} />
                  <td className="diff-view__text">{line.text}</td>
                </tr>
              ))}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  )
})
