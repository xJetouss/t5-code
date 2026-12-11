// T5 Code: the order the user gave their providers (Settings → Providers, drag and drop). Providers not
// in the list keep their usual place after the ordered ones.

export function orderByProviderOrder<T>(
  items: ReadonlyArray<T>,
  order: ReadonlyArray<string>,
  idOf: (item: T) => string,
): ReadonlyArray<T> {
  if (order.length === 0) return items;
  const rank = new Map(order.map((id, index) => [id, index] as const));
  return items
    .map((item, index) => ({ item, index, rank: rank.get(idOf(item)) }))
    .toSorted(
      (left, right) =>
        (left.rank ?? order.length) - (right.rank ?? order.length) || left.index - right.index,
    )
    .map(({ item }) => item);
}
