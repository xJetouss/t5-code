import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { ScrollView, View, type ScrollViewInstance } from "react-native";
import { KeyboardAvoidingView, useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import type { AppBarMenu, AppBarMenuItem } from "../../components/ui/AppBar.types";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { GlassSurface } from "../../components/ui/GlassSurface";
import { cn } from "../../lib/cn";
import { resolvePlainChatModel, type PlainChatModelOption } from "../../lib/plainChats";
import { NativeScrollViewMarker as ScrollViewMarker } from "../../native/NativeScrollViewMarker";
import {
  removePlainChat,
  sendPlainChatMessage,
  setPlainChatModel,
  stopPlainChatAnswer,
  usePlainChats,
} from "./plainChatsStore";
import { usePlainChatModels } from "./usePlainChatModels";

export function SettingsChatRouteScreen({
  route,
}: StaticScreenProps<{ readonly chatId?: string } | undefined>) {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const keyboardVisible = useKeyboardState((state) => state.isVisible);
  const bottomInset = keyboardVisible ? 8 : Math.max(insets.bottom, 12);
  const scrollRef = useRef<ScrollViewInstance>(null);
  // A new chat gets its id with the first message; the route keeps no params for it.
  const [chatId, setChatId] = useState<string | null>(route.params?.chatId ?? null);
  const [draft, setDraft] = useState("");
  const [composerHeight, setComposerHeight] = useState(64);
  const [pickedKey, setPickedKey] = useState<string | null>(null);
  const [pickedEnvironment, setPickedEnvironment] = useState<EnvironmentId | null>(null);
  const { chats, pending, errors } = usePlainChats();
  const chat = chats.find((entry) => entry.id === chatId) ?? null;
  const models = usePlainChatModels(chat?.environmentId ?? pickedEnvironment);
  const selected = resolvePlainChatModel(
    models.options,
    chat?.targetKey ?? pickedKey,
    models.environment?.environmentId ?? null,
  );
  const streaming = chat ? (pending[chat.id] ?? null) : null;
  const error = chat ? (errors[chat.id] ?? null) : null;
  const messages = chat?.messages ?? [];

  const choose = (option: PlainChatModelOption) => {
    setPickedKey(option.key);
    if (chat) setPlainChatModel(chat, option);
  };
  const send = () => {
    const text = draft.trim();
    if (!text || !selected || streaming) return;
    setDraft("");
    setChatId(sendPlainChatMessage(chat, selected, text));
  };

  const groups = new Map<string, PlainChatModelOption[]>();
  for (const option of models.options) {
    const group = groups.get(option.group);
    if (group) group.push(option);
    else groups.set(option.group, [option]);
  }
  const modelItems: AppBarMenuItem[] = [...groups].map(([group, options]) => ({
    id: `group:${group}`,
    title: group,
    inline: groups.size === 1,
    items: options.map((option) => ({
      id: option.key,
      title: option.label,
      selected: option.key === selected?.key,
      onPress: () => choose(option),
    })),
  }));
  const environmentItems: AppBarMenuItem[] =
    models.environments.length > 1 && chat === null
      ? [
          {
            id: "environments",
            title: gt`Environment`,
            items: models.environments.map((environment) => ({
              id: `environment:${environment.environmentId}`,
              title: environment.label,
              selected: environment.environmentId === models.environment?.environmentId,
              onPress: () => {
                setPickedEnvironment(environment.environmentId);
                setPickedKey(null);
              },
            })),
          },
        ]
      : [];
  const menus: AppBarMenu[] = [
    {
      title: gt`Model`,
      icon: "brain",
      status: selected?.label,
      items: [...modelItems, ...environmentItems],
    },
  ];

  return (
    <KeyboardAvoidingView automaticOffset behavior="height" className="flex-1 bg-screen">
      <AppBar
        title={chat?.title || gt`New chat`}
        subtitle={selected ? `${selected.group} · ${selected.label}` : null}
        onBack={() => navigation.goBack()}
        menus={menus}
        actions={
          chat
            ? [
                {
                  accessibilityLabel: gt`Delete chat`,
                  icon: "trash",
                  destructive: true,
                  overflowOnly: true,
                  onPress: () =>
                    Dialog.confirm({
                      title: gt`Delete this chat?`,
                      message: gt`It is only kept on this device and cannot be restored.`,
                      confirmText: gt`Delete`,
                      destructive: true,
                      onConfirm: () => {
                        removePlainChat(chat.id);
                        navigation.goBack();
                      },
                    }),
                },
              ]
            : []
        }
      />
      <ScrollViewMarker style={{ flex: 1 }}>
        <ScrollView
          ref={scrollRef}
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          keyboardShouldPersistTaps="handled"
          onContentSizeChange={() => scrollRef.current?.scrollToEnd({ animated: false })}
          contentContainerClassName="gap-4"
          contentContainerStyle={{
            padding: 20,
            paddingBottom: composerHeight + bottomInset + 24,
          }}
        >
          {models.options.length === 0 && !models.loading ? (
            <Text className="text-sm text-foreground-muted">
              <T>
                No chat model yet. Start a local model or add an OpenAI-compatible provider on web
                or desktop.
              </T>
            </Text>
          ) : null}
          {messages.length === 0 && !streaming ? (
            <View className="items-center gap-1 py-16">
              <Text className="text-lg font-t3-medium text-foreground">
                <T>What do you want to talk about?</T>
              </Text>
              <Text className="text-sm text-foreground-muted">
                <T>A plain chat: no tools, no files, no project.</T>
              </Text>
            </View>
          ) : null}
          {messages.map((message, index) => (
            <View
              // oxlint-disable-next-line react/no-array-index-key -- messages are only appended, never reordered.
              key={index}
              className={cn("gap-1", message.role === "user" ? "max-w-[85%] self-end" : "")}
            >
              <Text
                selectable
                className={cn(
                  "text-base text-foreground",
                  message.role === "user" && "rounded-2xl bg-subtle-strong px-3.5 py-2",
                )}
              >
                {message.content}
              </Text>
              {message.role === "assistant" && message.modelLabel ? (
                <Text className="text-2xs text-foreground-muted">
                  {message.tokensPerSecond
                    ? gt`${{ model: message.modelLabel }} · ${{ speed: message.tokensPerSecond.toFixed(1) }} tokens/s`
                    : message.modelLabel}
                </Text>
              ) : null}
            </View>
          ))}
          {streaming ? (
            <View className="gap-1">
              {streaming.text ? (
                <Text selectable className="text-base text-foreground">
                  {streaming.text}
                </Text>
              ) : (
                <View className="flex-row items-center gap-2">
                  <AppActivityIndicator />
                  <Text className="text-sm text-foreground-muted">
                    <T>Thinking…</T>
                  </Text>
                </View>
              )}
              {streaming.speed ? (
                <Text className="text-2xs text-foreground-muted">
                  {gt`${{ speed: streaming.speed.toFixed(1) }} tokens/s`}
                </Text>
              ) : null}
            </View>
          ) : null}
          {error ? (
            <Text selectable className="text-sm text-danger-foreground">
              {error}
            </Text>
          ) : null}
        </ScrollView>
      </ScrollViewMarker>
      <View className="absolute inset-x-4 bottom-0" style={{ paddingBottom: bottomInset }}>
        <GlassSurface
          chrome="none"
          onLayout={(event) => setComposerHeight(event.nativeEvent.layout.height)}
          className="flex-row items-end gap-1 p-1"
        >
          <TextInput
            accessibilityLabel={gt`Message`}
            multiline
            maxLength={100_000}
            placeholder={gt`Ask anything`}
            placeholderTextColorClassName="accent-foreground-muted"
            value={draft}
            onChangeText={setDraft}
            className="max-h-36 min-h-12 min-w-0 flex-1 rounded-[24px] border-0 bg-transparent px-4 py-3 text-base text-foreground"
          />
          <View>
            {streaming ? (
              <Button
                label={gt`Stop`}
                icon="stop.fill"
                disabled={!streaming.jobId}
                onPress={() => {
                  if (chat) stopPlainChatAnswer(chat, chat.environmentId);
                }}
              />
            ) : (
              <Button
                label={gt`Send`}
                tone="contrast"
                disabled={!draft.trim() || !selected}
                onPress={send}
              />
            )}
          </View>
        </GlassSurface>
      </View>
    </KeyboardAvoidingView>
  );
}
