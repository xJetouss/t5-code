// T5 Code: warns when a Cloudflare Workers AI URL carries an API token where the account ID goes.
import { T } from "gt-react";

import { cloudflareAccountIdLooksWrong } from "./customApiHarness.logic";

export function CloudflareAccountIdHint({ baseUrl }: { readonly baseUrl: string }) {
  if (!cloudflareAccountIdLooksWrong(baseUrl)) return null;
  return (
    <p role="alert" className="text-2xs font-normal text-warning">
      <T>This looks like an API token, not your account ID.</T>
    </p>
  );
}
