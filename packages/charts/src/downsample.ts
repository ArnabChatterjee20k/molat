// Fewer points for large data, chosen so the drawing looks the same.

export interface Point {
  x: number;
  y: number;
}

/**
 * Largest-Triangle-Three-Buckets: keeps the first and last point and, from each of `threshold - 2`
 * buckets between, the point making the largest triangle with its neighbours. Keeps peaks and dips
 * that averaging would flatten. Points must be sorted by x. Linear in the number of points.
 */
export function largestTriangleThreeBuckets<T extends Point>(points: readonly T[], threshold: number): T[] {
  const length = points.length;
  if (threshold >= length || threshold < 3) return points.slice();
  const sampled: T[] = [points[0]!];
  const bucketSize = (length - 2) / (threshold - 2);
  let previous = 0;
  for (let bucket = 0; bucket < threshold - 2; bucket++) {
    // The average of the next bucket stands in for the next chosen point.
    const nextStart = Math.floor((bucket + 1) * bucketSize) + 1;
    const nextEnd = Math.min(Math.floor((bucket + 2) * bucketSize) + 1, length);
    let averageX = 0;
    let averageY = 0;
    for (let i = nextStart; i < nextEnd; i++) {
      averageX += points[i]!.x;
      averageY += points[i]!.y;
    }
    const count = Math.max(1, nextEnd - nextStart);
    averageX /= count;
    averageY /= count;

    const start = Math.floor(bucket * bucketSize) + 1;
    const end = Math.floor((bucket + 1) * bucketSize) + 1;
    const anchor = points[previous]!;
    let largest = -1;
    let chosen = start;
    for (let i = start; i < end; i++) {
      const point = points[i]!;
      const area = Math.abs((anchor.x - averageX) * (point.y - anchor.y) - (anchor.x - point.x) * (averageY - anchor.y));
      if (area > largest) {
        largest = area;
        chosen = i;
      }
    }
    sampled.push(points[chosen]!);
    previous = chosen;
  }
  sampled.push(points[length - 1]!);
  return sampled;
}

/**
 * One point per cell of a grid laid over the plot, the first one seen in each cell. Overplotted
 * scatter points look the same with or without the rest. `cellOf` returns the cell index.
 */
export function onePointPerCell<T>(points: readonly T[], cellOf: (point: T) => number): T[] {
  const seen = new Set<number>();
  const kept: T[] = [];
  for (const point of points) {
    const cell = cellOf(point);
    if (seen.has(cell)) continue;
    seen.add(cell);
    kept.push(point);
  }
  return kept;
}
