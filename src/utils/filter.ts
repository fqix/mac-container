// The text filter of the resource views. No vscode dependency.

/**
 * Whether every word of `query` occurs in one of `fields`, ignoring case: "nginx running" matches a running container
 * of an nginx image. An empty query matches everything.
 */
export function matchesFilter(
  fields: readonly (string | undefined)[],
  query: string,
): boolean {
  const haystack = fields
    .filter((field): field is string => !!field)
    .map(field => field.toLowerCase());
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every(word => haystack.some(field => field.includes(word)));
}
