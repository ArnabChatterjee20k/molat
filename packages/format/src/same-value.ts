const isEmptyValue = (value: unknown): boolean => value === undefined || (typeof value === "object" && value !== null && Object.keys(value).length === 0);

const ownValue = (value: object, key: string): unknown => (Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined);

/** Whether two JSON values are the same. The order of fields doesn't count, and a missing field is the same as an empty one. */
export function isSameValue(first: unknown, second: unknown): boolean {
  const stack: [unknown, unknown][] = [[first, second]];
  while (stack.length > 0) {
    const [a, b] = stack.pop()!;
    if (a === b || (isEmptyValue(a) && isEmptyValue(b))) continue;
    if (typeof a !== "object" || typeof b !== "object" || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a)) {
      const other = b as unknown[];
      if (a.length !== other.length) return false;
      for (let i = 0; i < a.length; i++) if (a[i] !== other[i]) stack.push([a[i], other[i]]);
      continue;
    }
    // Only a field of its own: names such as `constructor` are ones that text can hold.
    for (const key of Object.keys(a)) stack.push([ownValue(a, key), ownValue(b, key)]);
    for (const key of Object.keys(b)) if (!Object.hasOwn(a, key)) stack.push([undefined, ownValue(b, key)]);
  }
  return true;
}
