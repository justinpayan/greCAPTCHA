"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";

export type DropdownMenuItem = {
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  /** Shown on hover, typically why the item is unavailable. */
  title?: string;
};

/**
 * A button that opens a short list of actions beneath it. Closes on choosing an item, on Escape
 * (returning focus to the button), and on a click anywhere else.
 */
export function DropdownMenu({
  label,
  items,
  disabled = false,
  title,
}: {
  label: string;
  items: DropdownMenuItem[];
  disabled?: boolean;
  title?: string;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: PointerEvent) {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener("pointerdown", onPointerDown);
    // Focus the first usable item so the keyboard can carry on from the button.
    root.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus();
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  function onMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false);
      trigger.current?.focus();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const enabled = [
      ...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'),
    ];
    if (!enabled.length) return;
    const at = enabled.indexOf(document.activeElement as HTMLButtonElement);
    const step = event.key === "ArrowDown" ? 1 : -1;
    enabled[(at + step + enabled.length) % enabled.length].focus();
  }

  return (
    <div className="dropdown-menu" ref={root}>
      <button
        ref={trigger}
        className="secondary dropdown-menu-trigger"
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        disabled={disabled}
        title={title}
        onClick={() => setOpen((current) => !current)}
      >
        {label}
        <span className="dropdown-menu-caret" aria-hidden="true">▾</span>
      </button>
      {open && (
        <div className="dropdown-menu-list" id={menuId} role="menu" onKeyDown={onMenuKeyDown}>
          {items.map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              disabled={item.disabled}
              title={item.title}
              onClick={() => {
                setOpen(false);
                item.onSelect();
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
