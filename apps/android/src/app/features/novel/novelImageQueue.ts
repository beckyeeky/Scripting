// Positions arrive in document order. Reorder only when the reader moves.
export function createImageQueue(positions: readonly number[]) {
  const pending = [...positions]
  let previousAnchor: number | undefined
  return (anchor: number): number | undefined => {
    if (anchor !== previousAnchor) {
      pending.sort((a, b) => Math.abs(b - anchor) - Math.abs(a - anchor) || a - b)
      previousAnchor = anchor
    }
    return pending.pop()
  }
}
