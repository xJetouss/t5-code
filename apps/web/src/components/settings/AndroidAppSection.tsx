// T5 Code: Settings → Connections. A QR code that downloads the T5 Code Android app from the
// newest GitHub release; the app then pairs by scanning the pairing QR under Authorized clients.
import { T, useGT } from "gt-react";
import { QrCodeIcon, SmartphoneIcon } from "lucide-react";

import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { QRCodeSvg } from "../ui/qr-code";
import { SettingsRow, SettingsSection } from "./settingsLayout";

/** Every release carries the APK under this name, so the link always gets the newest one. */
const ANDROID_APK_URL =
  "https://github.com/xJetouss/t5-code/releases/latest/download/T5-Code-android.apk";

export function AndroidAppSection() {
  const gt = useGT();
  return (
    <SettingsSection id="android-app" title={gt("Phone app")}>
      <SettingsRow
        title={gt("T5 Code for Android")}
        description={
          <T>
            1. Scan this QR with your phone and install the app. 2. Under Authorized clients, add a
            client. 3. In the app, tap Add and scan that pairing QR.
          </T>
        }
        control={
          <div className="flex items-center gap-2">
            <Popover>
              <PopoverTrigger render={<Button size="xs" variant="outline" />}>
                <QrCodeIcon className="size-3.5" aria-hidden="true" />
                <T>Show QR</T>
              </PopoverTrigger>
              <PopoverPopup side="bottom" align="end">
                <div className="flex flex-col items-center gap-2">
                  <div className="rounded-xl bg-white p-3">
                    <QRCodeSvg
                      value={ANDROID_APK_URL}
                      size={168}
                      level="M"
                      marginSize={1}
                      title={gt("Download T5 Code for Android")}
                    />
                  </div>
                  <p className="text-center text-xs text-muted-foreground">
                    <T>Scan to download the APK</T>
                  </p>
                </div>
              </PopoverPopup>
            </Popover>
            <Button
              size="xs"
              variant="ghost"
              render={<a href={ANDROID_APK_URL} target="_blank" rel="noreferrer" />}
            >
              <SmartphoneIcon className="size-3.5" aria-hidden="true" />
              <T>APK</T>
            </Button>
          </div>
        }
      />
    </SettingsSection>
  );
}
