// Fork feature: one place to connect a phone over Tailscale. Tailscale keeps the backend inside the
// user's own tailnet; the pairing link then authorizes the phone.
import { T } from "gt-react";

import { ConnectionsSettings } from "./ConnectionsSettings";

export function PhoneTailscaleSettings() {
  return (
    <div className="flex flex-col gap-4">
      <section className="mx-auto w-full max-w-3xl rounded-xl border bg-card p-4 text-sm">
        <h2 className="mb-2 text-base font-semibold text-foreground">
          <T>Use T5 Code on your phone with Tailscale</T>
        </h2>
        <ol className="list-decimal space-y-1.5 pl-5 text-muted-foreground">
          <li>
            <T>
              Install Tailscale on this computer and on your phone and sign in to the same account
              (tailscale.com/download).
            </T>
          </li>
          <li>
            <T>
              Turn on Tailscale HTTPS below. This backend is then reachable at your private MagicDNS
              HTTPS address, only from devices in your tailnet.
            </T>
          </li>
          <li>
            <T>
              Create a pairing link below, choose the Tailscale address under “Reach this machine
              via”, and scan the QR code with your phone.
            </T>
          </li>
        </ol>
      </section>
      <ConnectionsSettings view="access" />
    </div>
  );
}
