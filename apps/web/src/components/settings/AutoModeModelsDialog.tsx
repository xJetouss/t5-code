// T5 Code: picks many models for Auto mode at once, by checkbox: single models, a whole provider,
// all favorites, or everything a search finds. Nothing is saved before Apply.
import type { AutoModeMember, ProviderInstanceId } from "@t3tools/contracts";
import { sameAutoMember } from "@t3tools/shared/autoMode";
import { T, useGT } from "gt-react";
import { ChevronRightIcon, SearchIcon, StarIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import type { ProviderInstanceEntry } from "../../providerInstances";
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
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import {
  addAutoMembers,
  type AutoModelGroup,
  filterAutoModelGroups,
  removeAutoMembers,
} from "./autoModeModels.logic";

export function AutoModeModelsDialog({
  open,
  onOpenChange,
  groups,
  entries,
  favorites,
  members,
  onApply,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly groups: ReadonlyArray<AutoModelGroup>;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  /** The favorites Auto can use. */
  readonly favorites: ReadonlyArray<AutoModeMember>;
  readonly members: ReadonlyArray<AutoModeMember>;
  readonly onApply: (members: ReadonlyArray<AutoModeMember>) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-h-[85dvh] sm:max-w-2xl">
        {open ? (
          <DialogBody
            groups={groups}
            entries={entries}
            favorites={favorites}
            members={members}
            onCancel={() => onOpenChange(false)}
            onApply={(next) => {
              onApply(next);
              onOpenChange(false);
            }}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function DialogBody({
  groups,
  entries,
  favorites,
  members,
  onCancel,
  onApply,
}: {
  readonly groups: ReadonlyArray<AutoModelGroup>;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly favorites: ReadonlyArray<AutoModeMember>;
  readonly members: ReadonlyArray<AutoModeMember>;
  readonly onCancel: () => void;
  readonly onApply: (members: ReadonlyArray<AutoModeMember>) => void;
}) {
  const gt = useGT();
  const [picked, setPicked] = useState(members);
  const [query, setQuery] = useState("");
  const [unfolded, setUnfolded] = useState<ReadonlySet<ProviderInstanceId>>(new Set());
  const shown = filterAutoModelGroups(groups, query);
  const searching = query.trim() !== "";
  const allShown = shown.flatMap((group) => group.models.map((model) => model.member));
  const isPicked = (member: AutoModeMember) =>
    picked.some((candidate) => sameAutoMember(candidate, member));

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>Models in Auto</T>
        </DialogTitle>
        <DialogDescription>
          <T>Tick a provider to take all of its models, or unfold it to pick single ones.</T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="flex flex-col gap-3">
          <InputGroup>
            <InputGroupAddon>
              <SearchIcon aria-hidden />
            </InputGroupAddon>
            <InputGroupInput
              value={query}
              onChange={(event) => setQuery(event.target.value)}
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
            <span className="ms-auto text-xs tabular-nums text-muted-foreground">
              {gt`${{ count: picked.length }} selected`}
            </span>
          </div>
          <div className="flex flex-col divide-y divide-border rounded-lg border border-border">
            {shown.length === 0 ? (
              <p className="p-4 text-sm text-muted-foreground">
                <T>No model matches.</T>
              </p>
            ) : null}
            {shown.map((group) => {
              const entry = entries.find((candidate) => candidate.instanceId === group.instanceId);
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
        </div>
      </DialogPanel>
      <DialogFooter>
        <Button variant="outline" onClick={onCancel}>
          <T>Cancel</T>
        </Button>
        <Button onClick={() => onApply(picked)}>
          <T>Apply</T>
        </Button>
      </DialogFooter>
    </>
  );
}
