import { useGT, useMessages } from "gt-react";
import { memo, useRef } from "react";
import { ChevronDownIcon, ListTodoIcon } from "lucide-react";
import { Menu, MenuPopup, MenuTrigger } from "../ui/menu";
import { ComposerControl, ComposerControlIcon } from "./ComposerControl";
import { useComposerMenuProps } from "./composerEventScope";
import {
  ComposerEffortModeSections,
  describeComposerEffort,
  type EffortModeMenuProps,
  focusEffortModeTarget,
} from "./ComposerModelEffort";
import { resolveRuntimeModeOption } from "./runtimeModeConfig";
import { useComposerMenuState } from "./useComposerMenuState";

/**
 * Holds effort and mode while the row is too narrow for their own menu. T5 Code: the trigger
 * still shows the mode's icon and the effort bars, so a phone sees both at a glance.
 */
export const CompactComposerControlsMenu = memo(function CompactComposerControlsMenu(
  props: EffortModeMenuProps & {
    size?: "sm" | "xs";
    /** Close the portaled popup when its trigger hides. */
    hidden?: boolean;
  },
) {
  const gt = useGT();
  const composerFloatingLayerProps = useComposerMenuProps();
  const size = props.size ?? "sm";
  const [open, setOpen] = useComposerMenuState(props.hidden);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const messages = useMessages();
  const effort = describeComposerEffort(props.traits, "bars", size, messages);
  const plan = props.planModeSupported && props.interactionMode === "plan";
  const runtimeOption =
    props.runtimeModeOptions.find((option) => option.mode === props.runtimeMode) ??
    resolveRuntimeModeOption(props.runtimeMode, messages);
  const ModeIcon = plan ? ListTodoIcon : runtimeOption.icon;

  return (
    <Menu
      open={open}
      onOpenChange={setOpen}
      onOpenChangeComplete={(isOpen) => focusEffortModeTarget(isOpen, triggerRef.current)}
    >
      <MenuTrigger
        render={
          <ComposerControl
            ref={triggerRef}
            size={size}
            className="shrink-0 gap-1"
            aria-label={gt`Effort and mode: ${{ mode: plan ? gt`Plan` : runtimeOption.label }}`}
            data-composer-shortcut={props.hidden ? undefined : "composer.effort composer.mode"}
          />
        }
      >
        <ComposerControlIcon icon={ModeIcon} size={size} />
        {effort.suffix}
        <ChevronDownIcon aria-hidden="true" className="size-3 text-muted-foreground" />
      </MenuTrigger>
      <MenuPopup side="top" align="start" {...composerFloatingLayerProps}>
        <ComposerEffortModeSections {...props} />
      </MenuPopup>
    </Menu>
  );
});
