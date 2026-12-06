export const FAR_INFLIGHT_DISTANCE = 6;

export function buildBidirectionalOrder(total: number, anchorIndex: number): number[] {
  if (total <= 0) return [];
  const anchor = Math.max(0, Math.min(total - 1, Math.trunc(anchorIndex) || 0));
  const order = [anchor];
  for (let distance = 1; order.length < total; distance += 1) {
    if (anchor + distance < total) order.push(anchor + distance);
    if (anchor - distance >= 0) order.push(anchor - distance);
  }
  return order;
}

export function selectPreemptions(
  inFlight: ReadonlyMap<number, string>,
  pending: readonly number[],
  anchor: number,
  maxConcurrency: number,
  focusJump: boolean,
): number[] {
  if (!focusJump && inFlight.size < maxConcurrency) return [];
  const distance = (index: number) => Math.abs(index - anchor);
  const farthest = [...inFlight.keys()]
    .filter((index) => distance(index) > FAR_INFLIGHT_DISTANCE)
    .sort((a, b) => distance(b) - distance(a));

  // Pending pages are already ordered by distance from the anchor.
  return focusJump
    ? farthest
    : farthest.filter((index, i) => i < pending.length && distance(pending[i]) < distance(index));
}
