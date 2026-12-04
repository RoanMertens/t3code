import type { DesktopBridge } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { KeyRoundIcon } from "lucide-react";
import { useRef, useState } from "react";

import { OnePasswordIcon } from "../Icons";
import { Button } from "../ui/button";
import { Command, CommandInput, CommandItem, CommandList } from "../ui/command";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { PickerRowContent } from "../ui/picker-row-content";
import { Spinner } from "../ui/spinner";

type Bridge = NonNullable<DesktopBridge["onePassword"]>;
type Item = Extract<Awaited<ReturnType<Bridge["listItems"]>>, { items: unknown }>["items"][number];
type Field = Extract<
  Awaited<ReturnType<Bridge["listFields"]>>,
  { fields: unknown }
>["fields"][number];

/** The desktop app's 1Password bridge; undefined in a browser and on desktop builds without it. */
export const onePasswordBridge = (): Bridge | undefined =>
  typeof window === "undefined" ? undefined : window.desktopBridge?.onePassword;

/**
 * Picks a 1Password item on this machine and hands its value to the card, as if typed. The
 * 1Password app asks for Touch ID itself; the picker only ever holds item and field names.
 */
export function SecretRequestOnePasswordFill(props: {
  readonly bridge: Bridge;
  readonly disabled: boolean;
  readonly onFill: (value: string) => void;
  readonly onError: (message: string | null) => void;
}) {
  const { bridge } = props;
  const gt = useGT();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [items, setItems] = useState<ReadonlyArray<Item> | null>(null);
  // Set once an item with several fields is picked.
  const [choice, setChoice] = useState<{
    readonly item: Item;
    readonly fields: ReadonlyArray<Field>;
  } | null>(null);
  const [query, setQuery] = useState("");

  const close = () => {
    setItems(null);
    setChoice(null);
    setQuery("");
  };
  const dismiss = () => {
    // Dismissed without a read: the desktop host gives up the approval.
    void bridge.cancel().catch(() => undefined);
    close();
  };
  const run = async <A,>(call: () => Promise<A | { readonly error: string }>) => {
    setBusy(true);
    props.onError(null);
    const result = await call()
      .catch(() => ({ error: gt`Could not reach 1Password.` }))
      .finally(() => setBusy(false));
    if (typeof result === "object" && result !== null && "error" in result) {
      props.onError(result.error);
      close();
      return undefined;
    }
    return result as A;
  };

  const open = async () => {
    const result = await run(() => bridge.listItems());
    if (result !== undefined) setItems(result.items);
  };
  const fill = async (item: Item, field: Field) => {
    const result = await run(() =>
      bridge.readField({ vaultId: item.vaultId, itemId: item.id, fieldId: field.id }),
    );
    if (result === undefined) return;
    props.onFill(result.value);
    close();
  };
  const pickItem = async (item: Item) => {
    const result = await run(() => bridge.listFields({ vaultId: item.vaultId, itemId: item.id }));
    if (result === undefined) return;
    const concealed = result.fields.filter((field) => field.concealed);
    const only =
      concealed.length === 1
        ? concealed[0]
        : result.fields.length === 1
          ? result.fields[0]
          : undefined;
    if (only !== undefined) return fill(item, only);
    if (result.fields.length === 0) {
      props.onError(gt`That item has no fields with a value.`);
      return dismiss();
    }
    setQuery("");
    setChoice({ item, fields: result.fields });
  };

  const needle = query.trim().toLocaleLowerCase();
  const matches = (text: string) => text.toLocaleLowerCase().includes(needle);
  return (
    <>
      <Button
        ref={triggerRef}
        type="button"
        size="xs"
        variant="outline"
        disabled={props.disabled || busy}
        onClick={() => void open()}
      >
        {busy && items === null ? (
          <Spinner className="size-3.5" />
        ) : (
          <OnePasswordIcon aria-hidden />
        )}
        <T>Fill from 1Password</T>
      </Button>
      {/* The picker stays open during a read, so a value never lands after it was dismissed. */}
      {items !== null ? (
        <Dialog open onOpenChange={(next) => (next || busy ? undefined : dismiss())}>
          <DialogPopup className="max-w-md" finalFocus={triggerRef} showCloseButton={false}>
            <DialogTitle className="sr-only">
              <T>Fill from 1Password</T>
            </DialogTitle>
            <Command
              mode="none"
              value={query}
              onValueChange={setQuery}
              aria-label={gt`Choose a 1Password item`}
            >
              <CommandInput
                placeholder={
                  choice === null ? gt`Search 1Password items...` : gt`Choose a field...`
                }
                disabled={busy}
              />
              <CommandList className="max-h-80 overflow-y-auto">
                {choice === null
                  ? items
                      .filter((item) => matches(`${item.title} ${item.vaultName}`))
                      // ponytail: first 200 matches, virtualize if vaults get huge
                      .slice(0, 200)
                      .map((item) => (
                        <CommandItem
                          key={`${item.vaultId}/${item.id}`}
                          value={`${item.vaultId}/${item.id}`}
                          disabled={busy}
                          onClick={() => void pickItem(item)}
                        >
                          <PickerRowContent
                            icon={<KeyRoundIcon aria-hidden className="size-4 shrink-0" />}
                            title={<span className="truncate">{item.title}</span>}
                            description={
                              <span className="truncate text-xs text-muted-foreground">
                                {item.vaultName}
                              </span>
                            }
                          />
                        </CommandItem>
                      ))
                  : choice.fields
                      .filter((field) => matches(field.label))
                      .map((field) => (
                        <CommandItem
                          key={field.id}
                          value={field.id}
                          disabled={busy}
                          onClick={() => void fill(choice.item, field)}
                        >
                          <PickerRowContent
                            icon={<KeyRoundIcon aria-hidden className="size-4 shrink-0" />}
                            title={<span className="truncate">{field.label}</span>}
                            description={
                              <span className="truncate text-xs text-muted-foreground">
                                {choice.item.title}
                              </span>
                            }
                          />
                        </CommandItem>
                      ))}
              </CommandList>
            </Command>
          </DialogPopup>
        </Dialog>
      ) : null}
    </>
  );
}
