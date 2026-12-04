import {
  DesktopOnePasswordFieldRefSchema,
  DesktopOnePasswordFieldsResultSchema,
  DesktopOnePasswordItemRefSchema,
  DesktopOnePasswordItemsResultSchema,
  DesktopOnePasswordValueResultSchema,
} from "@t3tools/contracts";
import { createClient, DesktopAuth, ItemFieldType, type Client } from "@1password/sdk";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopClientSettings from "../../settings/DesktopClientSettings.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

// Fills a secret card from this machine's 1Password, whichever environment asked. The 1Password
// app shows its own Touch ID prompt, naming this app. Nothing read here is logged or cached.

// Fields are offered only if `readField` will accept their id back.
const isFieldId = Schema.is(DesktopOnePasswordFieldRefSchema.fields.fieldId);
// One approval covers a whole pick: the signed-in client is kept this long, values never are.
const CLIENT_LIFETIME_MS = 2 * 60_000;

const failure = (cause: unknown) => ({
  // The SDK's errors name the problem (locked, prompt dismissed), never a secret.
  error:
    (cause instanceof Error ? cause.message : String(cause)).trim().slice(0, 300) ||
    "Could not read from 1Password.",
});

let session:
  | { readonly sdk: Client; readonly account: string; readonly expiresAt: number }
  | undefined;

/**
 * One approval covers one pick: `first` asks 1Password to approve, `next` reuses that approval,
 * and `last` uses it up.
 */
const withClient = Effect.fn("desktop.onePassword.withClient")(
  function* <A>(step: "first" | "next" | "last", use: (client: Client) => Promise<A>) {
    // The renderer hides the button when this is off; the host refuses as well.
    const settings = Option.getOrUndefined(
      // Unreadable settings count as off.
      yield* (yield* DesktopClientSettings.DesktopClientSettings).get.pipe(
        Effect.orElseSucceed(() => Option.none()),
      ),
    );
    const account = settings?.onePasswordFillEnabled ? settings.onePasswordFillAccount : "";
    if (account === "") {
      session = undefined;
      return failure("Turn on Fill secrets from 1Password in Settings and enter your account.");
    }
    const now = yield* Clock.currentTimeMillis;
    if (session !== undefined && session.account !== account) session = undefined;
    if (step === "first" || session === undefined || session.expiresAt < now) {
      session = undefined;
      const environment = yield* DesktopEnvironment.DesktopEnvironment;
      const client = yield* Effect.tryPromise({
        try: () =>
          createClient({
            auth: new DesktopAuth(account),
            // 1Password shows this name in its approval prompt.
            integrationName: environment.displayName,
            integrationVersion: environment.appVersion,
          }),
        catch: failure,
      });
      session = { sdk: client, account, expiresAt: now + CLIENT_LIFETIME_MS };
    }
    const { sdk } = session;
    // Given up before the read starts, so two reads at once cannot share one approval.
    if (step === "last") session = undefined;
    return yield* Effect.tryPromise({ try: () => use(sdk), catch: failure });
  },
  Effect.catch((error) =>
    Effect.sync(() => {
      session = undefined;
      return error;
    }),
  ),
);

export const listOnePasswordItems = makeIpcMethod({
  channel: IpcChannels.ONE_PASSWORD_LIST_ITEMS_CHANNEL,
  payload: Schema.Void,
  result: DesktopOnePasswordItemsResultSchema,
  handler: Effect.fn("desktop.ipc.onePassword.listItems")(function* () {
    return yield* withClient("first", async (client) => {
      const vaults = await client.vaults.list();
      // A vault this account may not list items in is skipped, not fatal.
      const lists = await Promise.allSettled(
        vaults.map(async (vault) =>
          (await client.items.list(vault.id)).map((item) => ({
            id: item.id,
            title: item.title,
            vaultId: vault.id,
            vaultName: vault.title,
          })),
        ),
      );
      const readable = lists.flatMap((list) => (list.status === "fulfilled" ? [list.value] : []));
      const refused = lists.find((list) => list.status === "rejected");
      if (readable.length === 0 && refused !== undefined) throw refused.reason;
      return { items: readable.flat() };
    });
  }),
});

export const listOnePasswordFields = makeIpcMethod({
  channel: IpcChannels.ONE_PASSWORD_LIST_FIELDS_CHANNEL,
  payload: DesktopOnePasswordItemRefSchema,
  result: DesktopOnePasswordFieldsResultSchema,
  handler: Effect.fn("desktop.ipc.onePassword.listFields")(function* ({ vaultId, itemId }) {
    return yield* withClient("next", async (client) => {
      const item = await client.items.get(vaultId, itemId);
      // Names only: the values stay in this process and are dropped here.
      // ponytail: one-time-password fields and odd field ids are left out.
      return {
        fields: item.fields
          .filter(
            (field) =>
              field.value !== "" && field.fieldType !== ItemFieldType.Totp && isFieldId(field.id),
          )
          .map((field) => ({
            id: field.id,
            label: field.title || field.id,
            concealed: field.fieldType === ItemFieldType.Concealed,
          })),
      };
    });
  }),
});

export const readOnePasswordField = makeIpcMethod({
  channel: IpcChannels.ONE_PASSWORD_READ_FIELD_CHANNEL,
  payload: DesktopOnePasswordFieldRefSchema,
  result: DesktopOnePasswordValueResultSchema,
  handler: Effect.fn("desktop.ipc.onePassword.readField")(function* (ref) {
    return yield* withClient("last", async (client) => {
      const item = await client.items.get(ref.vaultId, ref.itemId);
      const value = item.fields.find((field) => field.id === ref.fieldId)?.value ?? "";
      return value === "" ? { error: "That field is empty." } : { value };
    });
  }),
});

export const cancelOnePasswordPick = makeIpcMethod({
  channel: IpcChannels.ONE_PASSWORD_CANCEL_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  // A dismissed picker leaves no approval behind.
  handler: () =>
    Effect.sync(() => {
      session = undefined;
    }),
});
