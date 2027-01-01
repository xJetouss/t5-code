// T5 Code: a routing model's name, icon and models. Models are ticked one by one, a provider at a
// time, all favorites, or everything a search finds. Nothing is saved before Save.
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { AutoModeMember } from "@t3tools/contracts/settings";
import { sameAutoMember } from "@t3tools/shared/autoMode";
import { T, useGT, useMessages } from "gt-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  SearchIcon,
  StarIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import type { ProviderInstanceEntry } from "../../providerInstances";
import {
  embedRoutingIcon,
  ROUTING_SYMBOL_ICONS,
  ROUTING_VENDOR_ICONS,
  type RoutingModelIcon,
} from "../../routingModelIcons";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  addAutoMembers,
  type AutoModelGroup,
  filterAutoModelGroups,
  moveAutoMember,
  removeAutoMembers,
} from "./routingModels.logic";

interface RoutingModelDraft {
  readonly name: string;
  readonly icon: string;
  readonly members: ReadonlyArray<AutoModeMember>;
}

interface RoutingModelDialogProps {
  readonly isNew: boolean;
  readonly initial: RoutingModelDraft;
  readonly takenNames: ReadonlyArray<string>;
  readonly groups: ReadonlyArray<AutoModelGroup>;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  /** The favorites a routing model can use. */
  readonly favorites: ReadonlyArray<AutoModeMember>;
  readonly providerIcons: ReadonlyArray<RoutingModelIcon>;
  /** Both resolve to whether it was saved; the dialog stays open when it was not. */
  readonly onSave: (draft: RoutingModelDraft) => Promise<boolean>;
  readonly onDelete: (() => Promise<boolean>) | null;
}

export function RoutingModelDialog({
  open,
  onOpenChange,
  ...props
}: RoutingModelDialogProps & {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-h-[85dvh] sm:max-w-2xl">
        {open ? <DialogBody {...props} onClose={() => onOpenChange(false)} /> : null}
      </DialogPopup>
    </Dialog>
  );
}

function IconPicker({
  icon,
  providerIcons,
  onPick,
}: {
  readonly icon: string;
  readonly providerIcons: ReadonlyArray<RoutingModelIcon>;
  readonly onPick: (url: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const sections = [
    { title: gt`Symbols`, icons: ROUTING_SYMBOL_ICONS },
    { title: gt`Model makers`, icons: ROUTING_VENDOR_ICONS },
    { title: gt`Your providers`, icons: providerIcons },
  ];
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label={gt`Choose an icon`}
            className="grid size-9 shrink-0 cursor-pointer place-items-center rounded-lg border border-input bg-background outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:size-8"
          />
        }
      >
        <img alt="" src={icon} className="size-5 rounded-sm object-contain" />
      </PopoverTrigger>
      <PopoverPopup align="start" className="w-80">
        <div className="flex max-h-80 flex-col gap-3 overflow-y-auto">
          {sections
            .filter((section) => section.icons.length > 0)
            .map((section) => (
              <div key={section.title}>
                <p className="mb-1 text-xs text-muted-foreground">{section.title}</p>
                <div className="grid grid-cols-8 gap-1">
                  {section.icons.map((choice) => (
                    <Tooltip key={choice.url}>
                      <TooltipTrigger
                        render={
                          <button
                            type="button"
                            aria-label={m(choice.name)}
                            aria-pressed={choice.url === icon}
                            className="grid size-8 cursor-pointer place-items-center rounded-md outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-pressed:bg-accent aria-pressed:ring-1 aria-pressed:ring-inset aria-pressed:ring-primary"
                            onClick={() => {
                              onPick(choice.url);
                              setOpen(false);
                            }}
                          />
                        }
                      >
                        <img
                          alt=""
                          src={choice.url}
                          loading="lazy"
                          referrerPolicy="no-referrer"
                          className="size-5 rounded-sm object-contain"
                        />
                      </TooltipTrigger>
                      <TooltipPopup>{m(choice.name)}</TooltipPopup>
                    </Tooltip>
                  ))}
                </div>
              </div>
            ))}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function DialogBody({
  isNew,
  initial,
  takenNames,
  groups,
  entries,
  favorites,
  providerIcons,
  onSave,
  onDelete,
  onClose,
}: RoutingModelDialogProps & { readonly onClose: () => void }) {
  const gt = useGT();
  const [name, setName] = useState(initial.name);
  const [icon, setIcon] = useState(initial.icon);
  const [picked, setPicked] = useState(initial.members);
  const [saving, setSaving] = useState(false);
  const [showOrder, setShowOrder] = useState(false);
  const [query, setQuery] = useState("");
  const [unfolded, setUnfolded] = useState<ReadonlySet<ProviderInstanceId>>(new Set());
  const shown = filterAutoModelGroups(groups, query);
  const searching = query.trim() !== "";
  const allShown = shown.flatMap((group) => group.models.map((model) => model.member));
  const isPicked = (member: AutoModeMember) =>
    picked.some((candidate) => sameAutoMember(candidate, member));
  const trimmedName = name.trim();
  const nameTaken = takenNames.some(
    (taken) => taken.toLocaleLowerCase() === trimmedName.toLocaleLowerCase(),
  );
  const run = async (action: () => Promise<boolean>) => {
    setSaving(true);
    if (await action()) onClose();
    else setSaving(false);
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>{isNew ? <T>New routing model</T> : <T>Edit routing model</T>}</DialogTitle>
        <DialogDescription>
          <T>Tick a provider to take all of its models, or unfold it to pick single ones.</T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-2">
            <IconPicker icon={icon} providerIcons={providerIcons} onPick={setIcon} />
            <Input
              value={name}
              maxLength={60}
              autoFocus={isNew}
              onChange={(event) => setName(event.target.value)}
              placeholder={gt`Name`}
              aria-label={gt`Name`}
              aria-invalid={nameTaken || undefined}
            />
          </div>
          {nameTaken ? (
            <p className="text-xs text-destructive-foreground">
              <T>Another provider already has this name.</T>
            </p>
          ) : null}
          <InputGroup>
            <InputGroupAddon>
              <SearchIcon aria-hidden />
            </InputGroupAddon>
            <InputGroupInput
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setShowOrder(false);
              }}
              placeholder={gt`Search models or providers`}
              aria-label={gt`Search models or providers`}
            />
          </InputGroup>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="xs"
              variant="outline"
              disabled={favorites.every(isPicked)}
              onClick={() => setPicked(addAutoMembers(picked, favorites))}
            >
              <StarIcon className="size-3.5" />
              <T>Add all favorites</T>
            </Button>
            <Button
              size="xs"
              variant="outline"
              disabled={allShown.every(isPicked)}
              onClick={() => setPicked(addAutoMembers(picked, allShown))}
            >
              {searching ? <T>Add all found</T> : <T>Add all</T>}
            </Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={picked.length === 0}
              onClick={() => setPicked([])}
            >
              <T>Clear selection</T>
            </Button>
            <Button
              size="xs"
              variant="ghost-muted"
              className="ms-auto"
              aria-pressed={showOrder}
              disabled={picked.length === 0 && !showOrder}
              onClick={() => setShowOrder(!showOrder)}
            >
              {showOrder ? <T>All models</T> : gt`${{ count: picked.length }} selected · Order`}
            </Button>
          </div>
          {showOrder ? (
            <PickedModels picked={picked} groups={groups} onChange={setPicked} />
          ) : (
            <div className="flex flex-col divide-y divide-border rounded-lg border border-border">
              {shown.length === 0 ? (
                <p className="p-4 text-sm text-muted-foreground">
                  <T>No model matches.</T>
                </p>
              ) : null}
              {shown.map((group) => {
                const entry = entries.find(
                  (candidate) => candidate.instanceId === group.instanceId,
                );
                const own = group.models.map((model) => model.member);
                const count = own.filter(isPicked).length;
                const expanded = searching || unfolded.has(group.instanceId);
                return (
                  <div key={group.instanceId}>
                    <div className="flex items-center gap-2.5 px-3 py-2">
                      <Checkbox
                        checked={count === own.length}
                        indeterminate={count > 0 && count < own.length}
                        aria-label={gt`All models of ${{ provider: group.name }}`}
                        onCheckedChange={() =>
                          setPicked(
                            count === own.length
                              ? removeAutoMembers(picked, own)
                              : addAutoMembers(picked, own),
                          )
                        }
                      />
                      <button
                        type="button"
                        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm text-left text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        aria-expanded={expanded}
                        onClick={() => {
                          const next = new Set(unfolded);
                          if (!next.delete(group.instanceId)) next.add(group.instanceId);
                          setUnfolded(next);
                        }}
                      >
                        {entry ? (
                          <ProviderInstanceIcon
                            driverKind={entry.driverKind}
                            displayName={entry.displayName}
                            acpRegistryIconUrl={entry.acpRegistryIconUrl}
                            className="size-4"
                            iconClassName="size-4"
                          />
                        ) : null}
                        <span className="truncate">{group.name}</span>
                        <span className="ms-auto text-xs font-normal tabular-nums text-muted-foreground">
                          {count} / {own.length}
                        </span>
                        <ChevronRightIcon
                          aria-hidden
                          className={cn(
                            "size-4 text-muted-foreground transition-transform",
                            expanded && "rotate-90",
                          )}
                        />
                      </button>
                    </div>
                    {expanded ? (
                      <div className="pb-1.5">
                        {group.models.map((model) => {
                          const on = isPicked(model.member);
                          return (
                            <label
                              key={model.member.model}
                              className="flex cursor-pointer items-center gap-2.5 py-1 ps-9 pe-3 text-sm hover:bg-accent"
                            >
                              <Checkbox
                                checked={on}
                                onCheckedChange={() =>
                                  setPicked(
                                    on
                                      ? removeAutoMembers(picked, [model.member])
                                      : addAutoMembers(picked, [model.member]),
                                  )
                                }
                              />
                              <span className="truncate">{model.name}</span>
                            </label>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </DialogPanel>
      <DialogFooter>
        {onDelete ? (
          <Button
            variant="destructive-outline"
            className="sm:me-auto"
            disabled={saving}
            onClick={() => void run(onDelete)}
          >
            <T>Delete</T>
          </Button>
        ) : null}
        <Button variant="outline" onClick={onClose}>
          <T>Cancel</T>
        </Button>
        <Button
          disabled={saving || trimmedName === "" || nameTaken || picked.length === 0}
          onClick={() =>
            void run(async () =>
              onSave({ name: trimmedName, icon: await embedRoutingIcon(icon), members: picked }),
            )
          }
        >
          <T>Save</T>
        </Button>
      </DialogFooter>
    </>
  );
}

/** The chosen models in the order they are tried when several fit a task equally well. */
function PickedModels({
  picked,
  groups,
  onChange,
}: {
  readonly picked: ReadonlyArray<AutoModeMember>;
  readonly groups: ReadonlyArray<AutoModelGroup>;
  readonly onChange: (members: ReadonlyArray<AutoModeMember>) => void;
}) {
  const gt = useGT();
  const known = new Map<string, { readonly name: string; readonly provider: string }>(
    groups.flatMap((group) =>
      group.models.map(
        (model) =>
          [
            `${group.instanceId}\0${model.member.model}`,
            { name: model.name, provider: group.name },
          ] as const,
      ),
    ),
  );
  return (
    <div className="flex flex-col gap-2">
      <p className="text-xs text-muted-foreground">
        <T>Between models that fit a task equally well, the upper one goes first.</T>
      </p>
      <div className="flex flex-col divide-y divide-border rounded-lg border border-border">
        {picked.map((member, index) => {
          const model = known.get(`${member.instanceId}\0${member.model}`);
          const name = model?.name ?? member.model.replace(/^t[35]custom\//, "");
          return (
            <div
              key={`${member.instanceId}\0${member.model}`}
              className="flex items-center gap-2 py-1 ps-3 pe-1.5 text-sm"
            >
              <span className="min-w-0 flex-1 truncate">{name}</span>
              <span className="max-w-40 truncate text-xs text-muted-foreground">
                {model?.provider ?? gt`${{ provider: member.instanceId }} · not available, skipped`}
              </span>
              <Button
                size="icon-xs"
                variant="ghost-muted"
                disabled={index === 0}
                aria-label={gt`Move ${{ name }} up`}
                onClick={() => onChange(moveAutoMember(picked, index, -1))}
              >
                <ChevronUpIcon />
              </Button>
              <Button
                size="icon-xs"
                variant="ghost-muted"
                disabled={index === picked.length - 1}
                aria-label={gt`Move ${{ name }} down`}
                onClick={() => onChange(moveAutoMember(picked, index, 1))}
              >
                <ChevronDownIcon />
              </Button>
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Remove ${{ name }}`}
                onClick={() => onChange(removeAutoMembers(picked, [member]))}
              >
                <XIcon />
              </Button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
