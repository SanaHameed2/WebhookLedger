/**
 * Maximum nesting depth of a parsed JSON value, computed iteratively (no recursion, so hostile input
 * cannot overflow the stack). Returns Infinity-safe early exit once `limit` is exceeded.
 */
export function exceedsJsonDepth(value: unknown, limit: number): boolean {
  const stack: Array<{ v: unknown; depth: number }> = [{ v: value, depth: 1 }];
  while (stack.length > 0) {
    const { v, depth } = stack.pop() as { v: unknown; depth: number };
    if (typeof v !== "object" || v === null) continue;
    if (depth > limit) return true;
    const children = Array.isArray(v) ? v : Object.values(v as Record<string, unknown>);
    for (const c of children) stack.push({ v: c, depth: depth + 1 });
  }
  return false;
}
