import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { beforeEach, vi } from "vite-plus/test";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopClientSettings from "../../settings/DesktopClientSettings.ts";

const createClient = vi.hoisted(() => vi.fn());
vi.mock("@1password/sdk", () => ({
  createClient,
  DesktopAuth: class {
    readonly accountName: string;
    constructor(accountName: string) {
      this.accountName = accountName;
    }
  },
  ItemFieldType: { Concealed: "Concealed", Text: "Text", Totp: "Totp" },
}));
import {
  cancelOnePasswordPick,
  listOnePasswordFields,
  listOnePasswordItems,
  readOnePasswordField,
} from "./onePassword.ts";

const VAULT = "v".repeat(26);
const LOCKED_VAULT = "l".repeat(26);
const ITEM = "i".repeat(26);
const ref = { vaultId: VAULT, itemId: ITEM, fieldId: "password" };

const sdk = {
  vaults: {
    list: async () => [
      { id: VAULT, title: "Private" },
      { id: LOCKED_VAULT, title: "Locked" },
    ],
  },
  items: {
    list: async (vaultId: string) => {
      if (vaultId === LOCKED_VAULT) throw new Error("no permission");
      return [{ id: ITEM, title: "Server" }];
    },
    get: async () => ({
      fields: [
        { id: "username", title: "username", fieldType: "Text", value: "alice" },
        { id: "password", title: "password", fieldType: "Concealed", value: "hunter2" },
        { id: "code", title: "one-time password", fieldType: "Totp", value: "otpauth://x" },
        { id: "notes", title: "notes", fieldType: "Text", value: "" },
        { id: "odd id!", title: "odd", fieldType: "Text", value: "x" },
      ],
    }),
  },
};

const environment = Layer.succeed(
  DesktopEnvironment.DesktopEnvironment,
  DesktopEnvironment.DesktopEnvironment.of({
    displayName: "T3 Code (Test)",
    appVersion: "1.2.3",
  } as DesktopEnvironment.DesktopEnvironment["Service"]),
);
const layer = (settings: { readonly enabled: boolean; readonly account: string }) =>
  Layer.mergeAll(
    DesktopClientSettings.layerTest(
      Option.some({
        ...DEFAULT_CLIENT_SETTINGS,
        onePasswordFillEnabled: settings.enabled,
        onePasswordFillAccount: settings.account,
      }),
    ),
    environment,
  );
const on = layer({ enabled: true, account: "Test Account" });

// The approval is module state, so each test drops whatever the last one left.
const startOver = cancelOnePasswordPick.handler(undefined);

describe("onePassword IPC", () => {
  beforeEach(() => {
    createClient.mockReset();
    createClient.mockResolvedValue(sdk);
  });

  it.effect("is off by default", () =>
    Effect.gen(function* () {
      yield* startOver;
      const result = yield* listOnePasswordItems.handler(undefined);
      assert.property(result, "error");
      assert.strictEqual(createClient.mock.calls.length, 0);
    }).pipe(Effect.provide(Layer.mergeAll(DesktopClientSettings.layerTest(), environment))),
  );

  it.effect("refuses when on without an account, or off with one", () =>
    Effect.gen(function* () {
      yield* startOver;
      for (const settings of [
        { enabled: true, account: "" },
        { enabled: false, account: "Test Account" },
      ]) {
        const result = yield* readOnePasswordField
          .handler(ref)
          .pipe(Effect.provide(layer(settings)));
        assert.property(result, "error");
      }
      assert.strictEqual(createClient.mock.calls.length, 0);
    }),
  );

  it.effect("signs in as the configured account under the app\u2019s own name", () =>
    Effect.gen(function* () {
      yield* startOver;
      yield* listOnePasswordItems.handler(undefined);
      const [config] = createClient.mock.calls[0] ?? [];
      assert.strictEqual(config.auth.accountName, "Test Account");
      assert.strictEqual(config.integrationName, "T3 Code (Test)");
      assert.strictEqual(config.integrationVersion, "1.2.3");
    }).pipe(Effect.provide(on)),
  );

  it.effect("lists readable vaults and skips one that refuses", () =>
    Effect.gen(function* () {
      yield* startOver;
      assert.deepStrictEqual(yield* listOnePasswordItems.handler(undefined), {
        items: [{ id: ITEM, title: "Server", vaultId: VAULT, vaultName: "Private" }],
      });
    }).pipe(Effect.provide(on)),
  );

  it.effect("lists field names without values, leaving out empty, one-time and odd fields", () =>
    Effect.gen(function* () {
      yield* startOver;
      const result = yield* listOnePasswordFields.handler({ vaultId: VAULT, itemId: ITEM });
      assert.deepStrictEqual(result, {
        fields: [
          { id: "username", label: "username", concealed: false },
          { id: "password", label: "password", concealed: true },
        ],
      });
      assert.notInclude(JSON.stringify(result), "hunter2");
    }).pipe(Effect.provide(on)),
  );

  it.effect("covers one whole pick with one approval, then asks again", () =>
    Effect.gen(function* () {
      yield* startOver;
      yield* listOnePasswordItems.handler(undefined);
      yield* listOnePasswordFields.handler({ vaultId: VAULT, itemId: ITEM });
      assert.deepStrictEqual(yield* readOnePasswordField.handler(ref), { value: "hunter2" });
      assert.strictEqual(createClient.mock.calls.length, 1);

      yield* readOnePasswordField.handler(ref);
      assert.strictEqual(createClient.mock.calls.length, 2);
    }).pipe(Effect.provide(on)),
  );

  it.effect("asks again each time the list is opened", () =>
    Effect.gen(function* () {
      yield* startOver;
      yield* listOnePasswordItems.handler(undefined);
      yield* listOnePasswordItems.handler(undefined);
      assert.strictEqual(createClient.mock.calls.length, 2);
    }).pipe(Effect.provide(on)),
  );

  it.effect("does not let two reads at once share one approval", () =>
    Effect.gen(function* () {
      yield* startOver;
      yield* listOnePasswordItems.handler(undefined);
      yield* Effect.all([readOnePasswordField.handler(ref), readOnePasswordField.handler(ref)], {
        concurrency: "unbounded",
      });
      assert.strictEqual(createClient.mock.calls.length, 2);
    }).pipe(Effect.provide(on)),
  );

  it.effect("gives up the approval when the pick is cancelled", () =>
    Effect.gen(function* () {
      yield* startOver;
      yield* listOnePasswordItems.handler(undefined);
      yield* cancelOnePasswordPick.handler(undefined);
      yield* readOnePasswordField.handler(ref);
      assert.strictEqual(createClient.mock.calls.length, 2);
    }).pipe(Effect.provide(on)),
  );

  it.effect("gives up the approval after a failure, and reports it without throwing", () =>
    Effect.gen(function* () {
      yield* startOver;
      yield* listOnePasswordItems.handler(undefined);
      createClient.mockRejectedValueOnce(new Error("authorization prompt dismissed"));
      const failing = {
        ...sdk,
        items: { ...sdk.items, get: async () => Promise.reject(new Error("locked")) },
      };
      createClient.mockResolvedValueOnce(failing);
      // Cancel first, so the next read has to sign in again.
      yield* cancelOnePasswordPick.handler(undefined);
      assert.deepStrictEqual(yield* readOnePasswordField.handler(ref), {
        error: "authorization prompt dismissed",
      });
      assert.deepStrictEqual(yield* readOnePasswordField.handler(ref), { error: "locked" });
      yield* readOnePasswordField.handler(ref);
      assert.strictEqual(createClient.mock.calls.length, 4);
    }).pipe(Effect.provide(on)),
  );

  it.effect("rejects ids that are not 1Password ids", () =>
    Effect.gen(function* () {
      yield* startOver;
      const exit = yield* Effect.exit(
        readOnePasswordField.handler({ ...ref, itemId: "--account=other" }),
      );
      assert.strictEqual(exit._tag, "Failure");
      assert.strictEqual(createClient.mock.calls.length, 0);
    }).pipe(Effect.provide(on)),
  );
});
