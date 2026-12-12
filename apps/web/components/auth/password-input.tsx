"use client";

import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@rampart/ui/components/input-group";
import { EyeIcon, EyeOffIcon } from "lucide-react";
import { type ComponentProps, type KeyboardEvent, useEffect, useRef, useState } from "react";

type Props = Omit<ComponentProps<"input">, "type"> & { id: string };

/**
 * A password field with a show/hide toggle and a Caps Lock hint, shown inside
 * the field so nothing below it moves. It hides itself again when the form is
 * submitted, so password managers see a password field when they save.
 */
export function PasswordInput({ id, ref: outerRef, onKeyDown, onKeyUp, onBlur, ...props }: Props) {
  const ref = useRef<HTMLInputElement>(null);
  const [visible, setVisible] = useState(false);
  const [capsLock, setCapsLock] = useState(false);

  useEffect(() => {
    const form = ref.current?.form;
    if (!form) return;
    const hide = () => setVisible(false);
    form.addEventListener("submit", hide);
    return () => form.removeEventListener("submit", hide);
  }, []);

  const readCapsLock = (event: KeyboardEvent<HTMLInputElement>) => {
    // Some keys (and synthetic events) don't carry modifier state.
    if (typeof event.getModifierState === "function") setCapsLock(event.getModifierState("CapsLock"));
  };

  return (
    <InputGroup>
      <InputGroupInput
        ref={(node) => {
          ref.current = node;
          if (typeof outerRef === "function") outerRef(node);
          else if (outerRef) outerRef.current = node;
        }}
        id={id}
        type={visible ? "text" : "password"}
        spellCheck={false}
        autoCapitalize="off"
        onKeyDown={(e) => {
          readCapsLock(e);
          onKeyDown?.(e);
        }}
        onKeyUp={(e) => {
          readCapsLock(e);
          onKeyUp?.(e);
        }}
        onBlur={(e) => {
          setCapsLock(false);
          onBlur?.(e);
        }}
        {...props}
      />
      <InputGroupAddon align="inline-end">
        <span aria-live="polite" className="text-xs whitespace-nowrap text-muted-foreground">
          {capsLock ? "Caps Lock is on" : ""}
        </span>
        <InputGroupButton
          size="icon-xs"
          aria-label="Show password"
          aria-pressed={visible}
          aria-controls={id}
          className="touch:size-9"
          onClick={() => {
            setVisible((v) => !v);
            ref.current?.focus();
          }}
        >
          <span aria-hidden="true" className="swap swap-icon">
            <EyeIcon {...(visible ? { "data-off": "" } : {})} />
            <EyeOffIcon {...(visible ? {} : { "data-off": "" })} />
          </span>
        </InputGroupButton>
      </InputGroupAddon>
    </InputGroup>
  );
}
