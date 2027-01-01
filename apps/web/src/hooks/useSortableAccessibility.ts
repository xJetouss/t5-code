import type { DndContextProps } from "@dnd-kit/core";
import { useGT } from "gt-react";

/** What a screen reader hears while the user reorders a list with the keyboard. */
export function useSortableAccessibility(
  nameOf: (id: string | number) => string,
): NonNullable<DndContextProps["accessibility"]> {
  const gt = useGT();
  return {
    screenReaderInstructions: {
      draggable: gt`To pick up a block, press Space or Enter. Use the arrow keys to move it, Space or Enter to drop it, and Escape to cancel.`,
    },
    announcements: {
      onDragStart: ({ active }) => gt`Picked up ${{ item: nameOf(active.id) }}.`,
      // dnd-kit calls this only when the target changes, so moving within one stays quiet.
      onDragOver: ({ active, over }) =>
        over === null
          ? undefined
          : over.id === active.id
            ? gt`${{ item: nameOf(active.id) }} is back in its place.`
            : gt`${{ item: nameOf(active.id) }} is over ${{ target: nameOf(over.id) }}.`,
      onDragMove: () => undefined,
      onDragEnd: ({ active, over }) =>
        over === null || over.id === active.id
          ? gt`Put ${{ item: nameOf(active.id) }} back.`
          : gt`Dropped ${{ item: nameOf(active.id) }} at ${{ target: nameOf(over.id) }}.`,
      onDragCancel: ({ active }) => gt`Put ${{ item: nameOf(active.id) }} back.`,
    },
  };
}
