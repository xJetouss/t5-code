// T5 Code: Settings → General rows for the thinking animation and the changing words.
import { THINKING_ANIMATIONS, type ThinkingAnimation } from "@t3tools/contracts/settings";
import { msg, T, useGT, useMessages } from "gt-react";
import type { ReactNode } from "react";

import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { ThinkingMarkIcon } from "../chat/ThinkingIndicator";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const ANIMATION_LABELS: Record<ThinkingAnimation, string> = {
  random: msg("Surprise me (random)"),
  spark: msg("Spark"),
  orbit: msg("Orbit"),
  pulse: msg("Pulse"),
  wave: msg("Wave"),
  dots: msg("Dots"),
  bars: msg("Equalizer"),
  morph: msg("Morph"),
  ripple: msg("Ripple"),
  helix: msg("Helix"),
  bounce: msg("Bounce"),
  flip: msg("Flip"),
  comet: msg("Comet"),
  grid: msg("Grid"),
  breathe: msg("Breathe"),
  typing: msg("Typing"),
  brain: msg("Brain"),
};

const isAnimation = (value: unknown): value is ThinkingAnimation =>
  typeof value === "string" && (THINKING_ANIMATIONS as ReadonlyArray<string>).includes(value);

export function ThinkingAnimationSettingsRows() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const animation = useClientSettings((settings) => settings.thinkingAnimation);
  const words = useClientSettings((settings) => settings.thinkingWords);
  return (
    <>
      <SettingsRow
        {...setting("thinking-animation")}
        description={<T>The moving mark next to “Thinking” while an agent works.</T>}
        control={
          <Select
            value={animation}
            onValueChange={(value) => {
              if (isAnimation(value)) void updateClientSettings({ thinkingAnimation: value });
            }}
          >
            <SelectTrigger size="sm" className="min-w-48" aria-label={gt`Thinking animation`}>
              {animation === "random" ? null : <ThinkingMarkIcon mark={animation} />}
              <SelectValue>{m(ANIMATION_LABELS[animation])}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {THINKING_ANIMATIONS.map((option) => (
                <SelectItem key={option} value={option}>
                  <span className="inline-flex items-center gap-2">
                    {option === "random" ? (
                      <span className="size-4" aria-hidden="true" />
                    ) : (
                      <ThinkingMarkIcon mark={option} />
                    )}
                    {m(ANIMATION_LABELS[option])}
                  </span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      <SettingsRow
        {...setting("thinking-words")}
        description={
          <T>Swap “Thinking” for changing words like Pondering, Brewing or Connecting the dots.</T>
        }
        control={
          <Switch
            checked={words}
            onCheckedChange={(checked) => void updateClientSettings({ thinkingWords: checked })}
            aria-label={gt`Changing thinking words`}
          />
        }
      />
      <ComposerToggleRow
        id="voice-button"
        settingKey="showVoiceButton"
        description={
          <T>Show the microphone button next to Send. The voice shortcut works either way.</T>
        }
      />
      <ComposerToggleRow
        id="graphify-button"
        settingKey="showGraphifyButton"
        description={
          <T>Show the Graphify checkbox next to Send. Off also stops the graphify hint.</T>
        }
      />
      <ComposerToggleRow
        id="provider-limit"
        settingKey="showProviderLimit"
        description={
          <T>Show the selected provider's fullest limit on the right of the composer.</T>
        }
      />
    </>
  );
}

function ComposerToggleRow({
  id,
  settingKey,
  description,
}: {
  readonly id: "voice-button" | "graphify-button" | "provider-limit";
  readonly settingKey: "showVoiceButton" | "showGraphifyButton" | "showProviderLimit";
  readonly description: ReactNode;
}) {
  const setting = useSearchableSetting();
  const row = setting(id);
  const checked = useClientSettings((settings) => settings[settingKey]);
  return (
    <SettingsRow
      {...row}
      description={description}
      control={
        <Switch
          checked={checked}
          onCheckedChange={(next) => void updateClientSettings({ [settingKey]: next })}
          aria-label={row.title}
        />
      }
    />
  );
}
