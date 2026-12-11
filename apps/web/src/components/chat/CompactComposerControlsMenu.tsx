import { useGT } from "gt-react";
import { memo, useRef } from "react";
import { EllipsisIcon } from "lucide-react";
import { Menu, MenuPopup, MenuTrigger } from "../ui/menu";
import { ComposerControl, ComposerControlIcon } from "./ComposerControl";
import { useComposerMenuProps } from "./composerEventScope";
import {
  ComposerEffortModeSections,
  type EffortModeMenuProps,
  focusEffortModeTarget,
} from "./ComposerModelEffort";
import { useComposerMenuState } from "./useComposerMenuState";

/** Holds effort and mode while the row is too narrow for their own menu. */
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
            className="shrink-0"
            aria-label={gt`More composer controls`}
            data-composer-shortcut={props.hidden ? undefined : "composer.effort composer.mode"}
          />
        }
      >
        <ComposerControlIcon icon={EllipsisIcon} size={size} />
      </MenuTrigger>
      <MenuPopup side="top" align="start" {...composerFloatingLayerProps}>
        <ComposerEffortModeSections {...props} />
      </MenuPopup>
    </Menu>
  );
});
