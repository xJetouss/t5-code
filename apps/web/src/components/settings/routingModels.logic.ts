// T5 Code: the selection behind a routing model: adding and removing many models at once.
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { AutoModeMember } from "@t3tools/contracts/settings";
import { sameAutoMember } from "@t3tools/shared/autoMode";

export interface AutoModelGroup {
  readonly instanceId: ProviderInstanceId;
  readonly name: string;
  readonly models: ReadonlyArray<{ readonly member: AutoModeMember; readonly name: string }>;
}

/** The groups with the models a search finds; a provider's name finds all of its models. */
export function filterAutoModelGroups(
  groups: ReadonlyArray<AutoModelGroup>,
  query: string,
): ReadonlyArray<AutoModelGroup> {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return groups
    .map((group) => ({
      ...group,
      models: group.models.filter((model) => {
        const text = `${group.name} ${model.name} ${model.member.model}`.toLowerCase();
        return words.every((word) => text.includes(word));
      }),
    }))
    .filter((group) => group.models.length > 0);
}

/** New members go last, so the order the user gave the others stays. */
export function addAutoMembers(
  members: ReadonlyArray<AutoModeMember>,
  added: ReadonlyArray<AutoModeMember>,
): ReadonlyArray<AutoModeMember> {
  const next = [...members];
  for (const member of added) {
    if (!next.some((candidate) => sameAutoMember(candidate, member))) next.push(member);
  }
  return next;
}

export function removeAutoMembers(
  members: ReadonlyArray<AutoModeMember>,
  removed: ReadonlyArray<AutoModeMember>,
): ReadonlyArray<AutoModeMember> {
  return members.filter((member) => !removed.some((gone) => sameAutoMember(gone, member)));
}

export function moveAutoMember(
  members: ReadonlyArray<AutoModeMember>,
  index: number,
  by: -1 | 1,
): ReadonlyArray<AutoModeMember> {
  const next = [...members];
  const [moved] = next.splice(index, 1);
  if (!moved) return members;
  next.splice(index + by, 0, moved);
  return next;
}
