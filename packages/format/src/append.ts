/** Adds `items` to the end of `list`. Unlike `list.push(...items)`, it takes any number of them: a call has a limit on its arguments. */
export function append<T>(list: T[], items: readonly T[]): void {
  for (const item of items) list.push(item);
}
