import {
  buildTraitsTriggerDisplay,
  getDescriptorStringValue,
  isReasoningControl,
  selectableProviderOptionChoices,
} from "@t3tools/client-runtime/model-traits";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { EffortDisplay } from "@t3tools/contracts/settings";
import { getProviderOptionCurrentLabel } from "@t3tools/shared/model";
import { mSource as m, msg, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, GaugeIcon, ListTodoIcon, WorkflowIcon } from "lucide-react";
import { type ReactNode, useRef } from "react";

import type { MessageResolver } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ComposerControl, ComposerControlIcon, type ComposerControlSize } from "./ComposerControl";
import { ComposerPermissionsSection, type RuntimeModeOption } from "./ComposerFooterControls";
import {
  composerFloatingLayerProps,
  takeOpenTarget,
  useComposerMenuProps,
} from "./composerEventScope";
import { EffortGlyph, FastBolt, resolveEffortGlyph } from "./EffortGlyph";
import { resolveRuntimeModeOption } from "./runtimeModeConfig";
import {
  getTraitsSectionVisibility,
  type TraitsSelectionInput,
  ULTRATHINK_IN_BODY_NOTE,
  useTraitsSelection,
  ReasoningSlider,
} from "./TraitsPicker";
import { useComposerMenuState } from "./useComposerMenuState";

type SelectDescriptor = Extract<ProviderOptionDescriptor, { type: "select" }>;
type BooleanDescriptor = Extract<ProviderOptionDescriptor, { type: "boolean" }>;

/** Service tiers, Claude's Fast mode, and Ultracode sit in the footer, not the column. */
function splitSpeed(
  selects: ReadonlyArray<SelectDescriptor>,
  toggles: ReadonlyArray<BooleanDescriptor>,
) {
  const speedSelect = selects.find((descriptor) => descriptor.id === "serviceTier") ?? null;
  const fastToggle = toggles.find((descriptor) => descriptor.id === "fastMode") ?? null;
  const ultracodeToggle = toggles.find((descriptor) => descriptor.id === "ultracode") ?? null;
  return {
    speedSelect,
    fastToggle,
    ultracodeToggle,
    columnSelects: selects.filter((descriptor) => descriptor !== speedSelect),
    columnToggles: toggles.filter(
      (descriptor) => descriptor !== fastToggle && descriptor !== ultracodeToggle,
    ),
  };
}

type ColumnControl =
  | { kind: "select"; descriptor: SelectDescriptor }
  | { kind: "boolean"; descriptor: BooleanDescriptor };

/**
 * The column lists the model's reasoning levels under the header that names it. Other options,
 * such as an agent's session mode, sit below as one row each.
 */
function columnControls(
  selects: ReadonlyArray<SelectDescriptor>,
  toggles: ReadonlyArray<BooleanDescriptor>,
) {
  const { columnSelects, columnToggles } = splitSpeed(selects, toggles);
  const controls: ReadonlyArray<ColumnControl> = [
    ...columnSelects.map((descriptor) => ({ kind: "select" as const, descriptor })),
    ...columnToggles.map((descriptor) => ({ kind: "boolean" as const, descriptor })),
  ];
  const effort = controls.find((control) => isReasoningControl(control.descriptor)) ?? null;
  return { effort, others: controls.filter((control) => control !== effort) };
}

/**
 * What the model trigger shows after the model name: the effort word (or bars, per the
 * Appearance setting), a bolt for Fast, a workflow icon for Ultracode, and other traits such as a
 * context window.
 */
export function describeComposerEffort(
  traits: TraitsSelectionInput | null,
  effortDisplay: EffortDisplay,
  size: ComposerControlSize,
  resolve: MessageResolver = m,
): { suffix: ReactNode; detail: string | null } {
  if (!traits) return { suffix: null, detail: null };
  const visibility = getTraitsSectionVisibility({ ...traits, resolve });
  if (!visibility.hasAnyControls) return { suffix: null, detail: null };
  const modelSelection =
    traits.instanceId && traits.model
      ? { instanceId: traits.instanceId, model: traits.model, options: traits.modelOptions ?? [] }
      : null;
  const primary = visibility.primarySelectDescriptor;
  const display = buildTraitsTriggerDisplay(
    {
      descriptors: visibility.descriptors,
      primarySelectDescriptorId: primary?.id ?? null,
      ultrathinkPromptControlled: visibility.ultrathinkPromptControlled,
      modelSelection,
      reportedModelSelection: traits.reportedModelSelection,
    },
    resolve,
  );
  // The same reasoning control the column lists, wherever the agent put it among its options.
  const reasoning =
    columnControls(visibility.selectDescriptors, visibility.booleanDescriptors).effort
      ?.descriptor ?? null;
  const ultrathink = visibility.ultrathinkPromptControlled && reasoning === primary;
  const glyph =
    reasoning?.type === "select"
      ? resolveEffortGlyph(
          reasoning,
          ultrathink
            ? "ultrathink"
            : getDescriptorStringValue(reasoning, modelSelection, traits.reportedModelSelection),
        )
      : null;
  // Workflow levels such as Ultracode always show their name; the setting names every level.
  const word = glyph
    ? (glyph.special ?? (effortDisplay === "label" ? glyph.label : null))
    : !reasoning
      ? null
      : reasoning.type === "boolean"
        ? reasoning.currentValue === true
          ? resolve(msg`${{ option: reasoning.label }} On`)
          : resolve(msg`${{ option: reasoning.label }} Off`)
        : ultrathink
          ? "Ultrathink"
          : (getProviderOptionCurrentLabel(
              reasoning,
              modelSelection,
              traits.reportedModelSelection,
            ) ?? (reasoning.id === "thinking" ? reasoning.label : null));
  // Agent options such as modes live in the picker; the trigger adds only the context window.
  const contextWindow =
    visibility.contextWindowDescriptor &&
    getProviderOptionCurrentLabel(
      visibility.contextWindowDescriptor,
      modelSelection,
      traits.reportedModelSelection,
    );
  if (!word && !glyph && !display.speedIcon && !display.ultracode && !contextWindow)
    return { suffix: null, detail: display.label };
  return {
    detail: display.label,
    suffix: (
      <span
        className={cn(
          "flex shrink-0 items-center gap-1.5 text-muted-foreground group-hover/model-trigger:text-foreground group-data-pressed/model-trigger:text-foreground group-data-popup-open/model-trigger:text-foreground",
          // A word space after the model name: the regular trigger's gap is wider than one.
          size === "sm" && "-ms-0.5",
        )}
      >
        {word ? (
          <span data-composer-control-label className="max-w-24 truncate">
            {word}
          </span>
        ) : glyph ? (
          <EffortGlyph count={glyph.count} filled={glyph.filled} size={size} />
        ) : null}
        {display.speedIcon ? <FastBolt ultra={display.speedIcon === "ultrafast"} /> : null}
        {display.ultracode ? (
          <WorkflowIcon aria-hidden="true" data-composer-control-icon className="size-3" />
        ) : null}
        {contextWindow ? (
          <span
            // A label, so icon-only footers drop it; compacted rows drop it before the model.
            data-composer-control-label
            data-composer-secondary-trait
            className="max-w-24 truncate text-xs"
          >
            {contextWindow}
          </span>
        ) : null}
      </span>
    ),
  };
}

type TraitsSelection = ReturnType<typeof useTraitsSelection>;

/** What the mode menu offers besides the provider's permission modes. */
const PLAN_MODE = "plan";

/** Effort first, then the model's other options, then the mode. Shared by the menu and the overflow. */
export type EffortModeMenuProps = {
  traits: TraitsSelectionInput | null;
  runtimeMode: RuntimeMode;
  runtimeModeOptions: ReadonlyArray<RuntimeModeOption>;
  onRuntimeModeChange: (mode: RuntimeMode) => void;
  interactionMode: ProviderInteractionMode;
  /** Only providers that run a plan turn (Codex, Claude) offer Plan. */
  planModeSupported: boolean;
  onInteractionModeChange: (mode: ProviderInteractionMode) => void;
};

function OptionChoiceText(props: {
  label: string;
  description?: string | undefined;
  isDefault?: boolean | undefined;
}) {
  const gt = useGT();
  return (
    <span className="flex w-full min-w-0 items-center gap-3">
      <span className="flex min-w-0 flex-1 flex-col">
        <span dir="auto" className="truncate">
          {props.label}
        </span>
        {props.description ? (
          <span dir="auto" className="line-clamp-2 text-muted-foreground text-xs">
            {props.description}
          </span>
        ) : null}
      </span>
      {props.isDefault ? (
        <span className="text-muted-foreground/70 text-xs">
          {gt({ context: "marks the default option" })`Default`}
        </span>
      ) : null}
      <MenuRadioItemIndicator />
    </span>
  );
}

/** The model's reasoning levels as a stop track: they are what this menu is opened for most. */
function EffortSection(props: { control: ColumnControl; traits: TraitsSelection }) {
  const gt = useGT();
  const messages = useMessages();
  const { control, traits } = props;
  const locked =
    control.descriptor.id === traits.primarySelectDescriptor?.id && traits.ultrathinkInBodyText;
  return (
    <MenuGroup data-composer-effort>
      <MenuGroupLabel>{control.descriptor.label}</MenuGroupLabel>
      {locked ? (
        <div className="max-w-64 px-2 pb-1.5 text-muted-foreground/80 text-xs">
          {messages(ULTRATHINK_IN_BODY_NOTE)}
        </div>
      ) : null}
      {control.kind === "boolean" ? (
        <MenuRadioGroup
          value={control.descriptor.currentValue === true ? "on" : "off"}
          onValueChange={(value: string) =>
            traits.changeBoolean(control.descriptor.id, value === "on")
          }
        >
          {(["on", "off"] as const).map((value) => (
            <MenuRadioItem key={value} value={value}>
              <OptionChoiceText
                label={
                  value === "on"
                    ? gt({ context: "option state" })`On`
                    : gt({ context: "option state" })`Off`
                }
              />
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      ) : (
        <ReasoningSlider
          choices={selectableProviderOptionChoices(control.descriptor)}
          value={traits.selectValue(control.descriptor)}
          disabled={Boolean(locked)}
          modelLabel={traits.modelLabel}
          label={control.descriptor.label}
          onChange={(value) => {
            if (value !== traits.selectValue(control.descriptor)) {
              traits.changeSelect(control.descriptor, value);
            }
          }}
        />
      )}
    </MenuGroup>
  );
}

/** Any other select, such as speed or an agent's session mode: its choices open beside the menu. */
function OptionSubmenu(props: { descriptor: SelectDescriptor; traits: TraitsSelection }) {
  const { descriptor, traits } = props;
  const value = traits.selectValue(descriptor);
  const choices = selectableProviderOptionChoices(descriptor);
  const current = choices.find((choice) => choice.id === value)?.label ?? "";
  return (
    <MenuSub>
      <MenuSubTrigger aria-label={`${descriptor.label}: ${current}`}>
        <span className="min-w-0 flex-1 truncate">{descriptor.label}</span>
        <span className="max-w-32 truncate text-muted-foreground text-xs">{current}</span>
      </MenuSubTrigger>
      <MenuSubPopup className="max-w-72" {...composerFloatingLayerProps}>
        <MenuRadioGroup
          aria-label={descriptor.label}
          value={value}
          onValueChange={(next: string) => {
            if (next !== value) traits.changeSelect(descriptor, next);
          }}
        >
          {choices.map((choice) => (
            <MenuRadioItem key={choice.id} value={choice.id} closeOnClick>
              <OptionChoiceText
                label={choice.label}
                description={choice.description}
                isDefault={choice.isDefault}
              />
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuSubPopup>
    </MenuSub>
  );
}

function OptionSwitch(props: { descriptor: BooleanDescriptor; traits: TraitsSelection }) {
  const { descriptor, traits } = props;
  return (
    <MenuCheckboxItem
      variant="switch"
      checked={descriptor.currentValue === true}
      onCheckedChange={(checked) => traits.changeBoolean(descriptor.id, checked)}
    >
      <span className="flex items-center gap-1.5">
        {descriptor.id === "fastMode" ? <FastBolt ultra={false} /> : null}
        {descriptor.id === "ultracode" ? (
          <WorkflowIcon aria-hidden="true" className="size-3.5" />
        ) : null}
        {descriptor.label}
      </span>
    </MenuCheckboxItem>
  );
}

/** The selected model's effort and other options; nothing when it has none. */
function TraitsSections(props: { traits: TraitsSelectionInput }) {
  const traits = useTraitsSelection(props.traits);
  if (!traits.hasAnyControls) return null;
  if (traits.modelIsUnavailable) {
    return (
      <>
        {traits.descriptors.map((descriptor) => {
          const value = traits.currentLabel(descriptor);
          return value ? (
            <MenuGroup key={descriptor.id}>
              <MenuGroupLabel>{descriptor.label}</MenuGroupLabel>
              <div className="px-2 pb-1.5 text-muted-foreground/80 text-xs">{value}</div>
            </MenuGroup>
          ) : null;
        })}
      </>
    );
  }
  const { effort, others } = columnControls(traits.selectDescriptors, traits.booleanDescriptors);
  const { speedSelect, fastToggle, ultracodeToggle } = splitSpeed(
    traits.selectDescriptors,
    traits.booleanDescriptors,
  );
  const options: ReadonlyArray<ColumnControl> = [
    ...(speedSelect ? [{ kind: "select" as const, descriptor: speedSelect }] : []),
    ...(fastToggle ? [{ kind: "boolean" as const, descriptor: fastToggle }] : []),
    ...(ultracodeToggle ? [{ kind: "boolean" as const, descriptor: ultracodeToggle }] : []),
    ...others,
  ];
  // Separators only go between sections, never above the first or under the last.
  return (
    <>
      {effort ? <EffortSection control={effort} traits={traits} /> : null}
      {options.length > 0 ? (
        <>
          {effort ? <MenuSeparator /> : null}
          <MenuGroup>
            {options.map((control) =>
              control.kind === "boolean" ? (
                <OptionSwitch
                  key={control.descriptor.id}
                  descriptor={control.descriptor}
                  traits={traits}
                />
              ) : (
                <OptionSubmenu
                  key={control.descriptor.id}
                  descriptor={control.descriptor}
                  traits={traits}
                />
              ),
            )}
          </MenuGroup>
        </>
      ) : null}
    </>
  );
}

/** T5 Code: the same Permissions picker as the composer's "Full access" control, plus Plan. */
function ModeSection(props: EffortModeMenuProps) {
  const gt = useGT();
  const plan = props.planModeSupported && props.interactionMode === PLAN_MODE;
  return (
    <>
      <ComposerPermissionsSection
        runtimeMode={props.runtimeMode}
        runtimeModeOptions={props.runtimeModeOptions}
        onRuntimeModeChange={props.onRuntimeModeChange}
      />
      {props.planModeSupported ? (
        <>
          <MenuSeparator />
          <MenuCheckboxItem
            variant="switch"
            checked={plan}
            onCheckedChange={(checked) =>
              props.onInteractionModeChange(checked ? PLAN_MODE : "default")
            }
          >
            <span className="flex items-center gap-1.5">
              <ListTodoIcon aria-hidden="true" className="size-3.5" />
              {gt({ context: "mode that plans before changing anything" })`Plan first`}
            </span>
          </MenuCheckboxItem>
        </>
      ) : null}
    </>
  );
}

/** Which part a menu holds: the effort beside the model, the mode on its own, or both (overflow). */
export type EffortModePart = "effort" | "mode" | "both";

/** The effort/options/mode sections, for the composer's menus and its overflow menu. */
export function ComposerEffortModeSections(
  props: EffortModeMenuProps & { part?: EffortModePart | undefined },
) {
  const part = props.part ?? "both";
  return (
    <div className="flex w-72 max-w-[calc(100vw-2rem)] flex-col">
      {part !== "mode" && props.traits ? <TraitsSections traits={props.traits} /> : null}
      {part === "both" && props.traits ? <MenuSeparator /> : null}
      {part !== "effort" ? <ModeSection {...props} /> : null}
    </div>
  );
}

/** Opened by composer.effort or composer.mode: focus the effort slider or the checked mode. */
export function focusEffortModeTarget(open: boolean, trigger: HTMLElement | null): void {
  const target = takeOpenTarget(trigger);
  if (!open || !target) return;
  const popupId = trigger?.getAttribute("aria-controls");
  const popup = popupId ? document.getElementById(popupId) : null;
  const section =
    target === "effort"
      ? (popup?.querySelector("[data-composer-effort]") ??
        popup?.querySelector("[data-composer-permissions]"))
      : popup?.querySelector("[data-composer-permissions]");
  // The effort section is a slider; the permissions section focuses its checked mode.
  (
    section?.querySelector<HTMLElement>("[role='slider']") ??
    section?.querySelector<HTMLElement>("[aria-checked='true']")
  )?.focus({ preventScroll: true });
}

/**
 * The control beside the model picker: the effort level and the mode (Plan or a permission mode)
 * for the next turn. Picking a model never changes either here.
 */
export function ComposerEffortModeMenu(
  props: EffortModeMenuProps & {
    effortDisplay: EffortDisplay;
    size: ComposerControlSize;
    /** The user's default permission mode; another mode draws its icon in the label color. */
    defaultRuntimeMode: RuntimeMode | undefined;
    shortcuts?: string | undefined;
    disabled?: boolean;
    /** Close the portaled popup when its trigger hides. */
    hidden?: boolean;
    /** T5 Code: effort and mode are two controls; the effort one never sets the mode. */
    part?: EffortModePart;
  },
) {
  const part = props.part ?? "both";
  const gt = useGT();
  const messages = useMessages();
  const composerMenuProps = useComposerMenuProps();
  const [open, setOpen] = useComposerMenuState(props.hidden || props.disabled);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const effort = describeComposerEffort(props.traits, props.effortDisplay, props.size, messages);
  const hasEffort = effort.suffix !== null;
  const plan = props.planModeSupported && props.interactionMode === PLAN_MODE;
  const runtimeOption =
    props.runtimeModeOptions.find((option) => option.mode === props.runtimeMode) ??
    resolveRuntimeModeOption(props.runtimeMode, messages);
  const modeLabel = plan
    ? gt({ context: "mode that plans before changing anything" })`Plan`
    : runtimeOption.label;
  const ModeIcon = plan ? ListTodoIcon : runtimeOption.icon;
  const emphasized = plan || props.runtimeMode !== props.defaultRuntimeMode;
  const ariaLabel = [
    part !== "mode" && effort.detail ? gt`Effort: ${{ effort: effort.detail }}` : null,
    part !== "effort" ? gt`Mode: ${{ mode: modeLabel }}` : null,
  ]
    .filter(Boolean)
    .join(", ");
  if (part === "effort" && !hasEffort) return null;
  return (
    <Menu
      open={open}
      onOpenChange={setOpen}
      onOpenChangeComplete={(isOpen) => focusEffortModeTarget(isOpen, triggerRef.current)}
    >
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={
              <ComposerControl
                ref={triggerRef}
                size={props.size}
                disabled={props.disabled}
                aria-label={ariaLabel}
                data-composer-effort-mode-trigger
                data-composer-shortcut={props.shortcuts}
                className="group/model-trigger min-w-0 data-popup-open:bg-accent data-popup-open:text-foreground"
              />
            }
          />
        }
        label={ariaLabel}
      >
        {part !== "effort" ? (
          <ComposerControlIcon
            icon={ModeIcon}
            size={props.size}
            {...(emphasized ? { className: "text-current" } : {})}
          />
        ) : null}
        {/* The mode names itself when it is Plan or nothing else would label the control. */}
        {part === "mode" || (part === "both" && (plan || !effort.suffix)) ? (
          <span data-composer-control-label className="max-w-28 truncate">
            {modeLabel}
          </span>
        ) : null}
        {part === "effort" ? (
          // T5 Code: the effort word hides when the footer is narrow; the gauge keeps it named.
          <ComposerControlIcon icon={GaugeIcon} size={props.size} />
        ) : null}
        {part !== "mode" ? effort.suffix : null}
        <ChevronDownIcon
          aria-hidden="true"
          data-composer-control-chevron
          className="size-3 text-muted-foreground"
        />
      </SharedTooltipTrigger>
      <MenuPopup side="top" align="start" {...composerMenuProps}>
        <ComposerEffortModeSections {...props} part={part} />
      </MenuPopup>
    </Menu>
  );
}
