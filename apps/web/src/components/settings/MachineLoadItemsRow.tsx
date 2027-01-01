import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages, Var } from "gt-react";
import { ChevronDownIcon, GripVerticalIcon } from "lucide-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import {
  getClientSettings,
  updateClientSettings,
  useClientSettings,
} from "../../hooks/useSettings";
import { useSortableAccessibility } from "../../hooks/useSortableAccessibility";
import { cn } from "../../lib/utils";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import {
  machineLoadItems,
  machineReports,
  MACHINE_LOAD_ITEMS,
  type MachineLoadItemId,
  moveMachineLoadItem,
  RESET_MACHINE_LOAD_ITEMS,
  setMachineLoadItem,
} from "../chat/machineLoadItems";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function MachineLoadItemsRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const environmentId = usePrimaryEnvironmentId();
  const stored = useClientSettings((settings) => settings.machineLoadItems);
  const order = useClientSettings((settings) => settings.machineLoadOrder);
  const items = machineLoadItems({ machineLoadItems: stored, machineLoadOrder: order });
  const enabled = items.filter((item) => item.visible).length;
  return (
    <SettingsRow
      {...searchableSetting("machine-load-items")}
      description={gt`Choose the rows below thread details, such as CPU, temperatures and the graphics card, and their order.`}
      resetAction={
        Object.keys(stored).length === 0 && order.length === 0 ? null : (
          <SettingResetButton
            ariaLabel={gt`Reset machine load to default`}
            onClick={() => updateClientSettings(RESET_MACHINE_LOAD_ITEMS)}
          />
        )
      }
      control={
        <Popover>
          <PopoverTrigger
            render={
              <Button
                variant="outline"
                size="sm"
                className="w-full justify-between sm:w-40"
                aria-label={gt`Machine load: ${{ enabled }} of ${{ total: MACHINE_LOAD_ITEMS.length }} on`}
              />
            }
          >
            <T>
              <Var>{enabled}</Var> of <Var>{MACHINE_LOAD_ITEMS.length}</Var> on
            </T>
            <ChevronDownIcon aria-hidden />
          </PopoverTrigger>
          <PopoverPopup align="end" className="w-80">
            <MachineLoadItemsList items={items} environmentId={environmentId} />
          </PopoverPopup>
        </Popover>
      }
    />
  );
}

function MachineLoadItemsList(props: {
  readonly items: ReturnType<typeof machineLoadItems>;
  readonly environmentId: EnvironmentId | null;
}) {
  return props.environmentId === null ? (
    <ItemsList items={props.items} missing={NOTHING_MISSING} />
  ) : (
    <MeasuredItemsList items={props.items} environmentId={props.environmentId} />
  );
}

const NOTHING_MISSING: ReadonlySet<string> = new Set();

/** Says which values this computer has no sensor for; another one may still report them. */
function MeasuredItemsList(props: {
  readonly items: ReturnType<typeof machineLoadItems>;
  readonly environmentId: EnvironmentId;
}) {
  const result = useAtomValue(
    serverEnvironment.liveHostResources({ environmentId: props.environmentId, input: {} }),
  );
  const missing =
    result._tag === "Success"
      ? new Set(
          props.items.flatMap((item) => (machineReports(result.value, item.id) ? [] : [item.id])),
        )
      : NOTHING_MISSING;
  return <ItemsList items={props.items} missing={missing} />;
}

function ItemsList(props: {
  readonly items: ReturnType<typeof machineLoadItems>;
  readonly missing: ReadonlySet<string>;
}) {
  const m = useMessages();
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const accessibility = useSortableAccessibility((id) => {
    const item = props.items.find((candidate) => candidate.id === id);
    return item ? m(item.label) : String(id);
  });
  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    if (over === null || active.id === over.id) return;
    updateClientSettings({
      machineLoadOrder: moveMachineLoadItem(
        getClientSettings(),
        active.id as MachineLoadItemId,
        over.id as MachineLoadItemId,
      ),
    });
  };
  return (
    <DndContext
      sensors={sensors}
      accessibility={accessibility}
      collisionDetection={closestCenter}
      modifiers={[restrictToVerticalAxis, restrictToParentElement]}
      onDragEnd={handleDragEnd}
    >
      <SortableContext
        items={props.items.map((item) => item.id)}
        strategy={verticalListSortingStrategy}
      >
        <ul className="-m-1 grid">
          {props.items.map((item) => (
            <ItemRow
              key={item.id}
              id={item.id}
              name={m(item.label)}
              visible={item.visible}
              missing={props.missing.has(item.id)}
            />
          ))}
        </ul>
      </SortableContext>
    </DndContext>
  );
}

function ItemRow(props: {
  readonly id: MachineLoadItemId;
  readonly name: string;
  readonly visible: boolean;
  readonly missing: boolean;
}) {
  const gt = useGT();
  const { name } = props;
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: props.id });
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(
        "flex items-stretch rounded-md text-sm hover:bg-accent/60",
        isDragging && "relative z-10 bg-popover shadow-md hover:bg-popover",
      )}
    >
      <button
        type="button"
        ref={setActivatorNodeRef}
        {...attributes}
        {...listeners}
        aria-label={gt`Move ${{ name }}`}
        className="flex w-7 shrink-0 cursor-grab touch-none items-center justify-center rounded-md text-muted-foreground/70 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset active:cursor-grabbing"
      >
        <GripVerticalIcon className="size-3.5" aria-hidden />
      </button>
      <label className="flex min-h-8 min-w-0 flex-1 cursor-pointer items-center gap-2.5 py-1 pe-2">
        <Checkbox
          checked={props.visible}
          onCheckedChange={(visible) =>
            updateClientSettings({
              machineLoadItems: setMachineLoadItem(getClientSettings(), props.id, visible),
            })
          }
        />
        <span className="min-w-0 flex-1">
          <span className={cn("block truncate", !props.visible && "text-muted-foreground")}>
            {name}
          </span>
          {props.missing ? (
            <span className="block text-muted-foreground text-xs">
              {gt`Not reported by this computer`}
            </span>
          ) : null}
        </span>
      </label>
    </li>
  );
}
