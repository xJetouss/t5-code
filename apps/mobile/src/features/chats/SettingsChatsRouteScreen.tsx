import { useNavigation } from "@react-navigation/native";
import { use, type ReactNode } from "react";
import { useGT, useMessages } from "gt-react-native";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { EmptyState } from "../../components/ui/EmptyState";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { ListRow } from "../../components/ui/ListRow";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { relativeTime } from "../../lib/time";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import { usePlainChats } from "./plainChatsStore";

/** Chats: plain conversations with a model, without an agent. */
export function SettingsChatsRouteScreen() {
  return <ChatsListScreen />;
}

/**
 * The Chats list. As a workspace tab (`workspace`), it is a top-level destination beside
 * Threads, like the Threads | Chats switch on web.
 */
export function ChatsListScreen(props: {
  readonly workspace?: boolean;
  readonly headerTrailing?: ReactNode;
}) {
  const headerOnly = use(NativeWorkspaceTabActivityContext)?.headerOnly === true;
  const gt = useGT();
  const resolve = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { chats, pending, ready } = usePlainChats();
  const openChat = (chatId?: string) =>
    navigation.navigate("SettingsChat", chatId === undefined ? {} : { chatId });
  return (
    <SettingsScreen
      title={gt`Chats`}
      trailing={props.headerTrailing}
      workspaceRoot={props.workspace}
      actions={[
        { accessibilityLabel: gt`New chat`, icon: "square.and.pencil", onPress: () => openChat() },
      ]}
    >
      {headerOnly ? null : (
        <ScreenScrollView
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="gap-6 px-5 pt-4"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
        >
          {!ready ? (
            <View className="items-center py-10">
              <AppActivityIndicator colorClassName="accent-icon-muted" />
            </View>
          ) : chats.length === 0 ? (
            <EmptyState
              title={gt`No chats yet`}
              detail={gt`A plain chat with a local model or an API: no tools, no files, no project.`}
              actionLabel={gt`New chat`}
              onAction={() => openChat()}
            />
          ) : (
            <SettingsSection
              title={gt`Kept on this device`}
              footer={gt`Models come from the local runtimes and the OpenAI-compatible providers of the connected environment.`}
            >
              {chats.map((chat) => (
                <ListRow
                  key={chat.id}
                  icon="quote.bubble"
                  label={chat.title || gt`New chat`}
                  description={
                    pending[chat.id]
                      ? gt`Answering…`
                      : relativeTime(new Date(chat.updatedAt).toISOString(), undefined, resolve)
                  }
                  onPress={() => openChat(chat.id)}
                />
              ))}
            </SettingsSection>
          )}
        </ScreenScrollView>
      )}
    </SettingsScreen>
  );
}
