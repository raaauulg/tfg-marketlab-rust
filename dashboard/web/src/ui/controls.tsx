// Base controls shared by the top bar and the panels.

import { Popover, Select as RadixSelect, ToggleGroup } from "radix-ui";
import type { ReactElement, ReactNode } from "react";
import { ChevronIcon, HelpIcon } from "./icons";
import { readTheme } from "./theme";
import "./controls.css";

export interface ButtonProps {
  /** Accessible name; also the tooltip. Required for icon-only buttons. */
  label: string;
  children?: ReactNode;
  icon?: ReactNode;
  pressed?: boolean;
  disabled?: boolean;
  onClick(): void;
  testId?: string;
}

export function Button({ label, children, icon, pressed, disabled, onClick, testId }: ButtonProps): ReactElement {
  return (
    <button
      type="button"
      className={children === undefined ? "ml-btn ml-btn--icon" : "ml-btn"}
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      data-testid={testId}
    >
      {icon}
      {children}
    </button>
  );
}

export interface Option<T extends string | number> {
  value: T;
  label: string;
}

export interface ChoiceProps<T extends string | number> {
  /** Accessible name of the group. */
  label: string;
  value: T;
  options: ReadonlyArray<Option<T>>;
  onChange(value: T): void;
  testId?: string;
}

/** A row of mutually exclusive options. */
export function Segmented<T extends string | number>({ label, value, options, onChange, testId }: ChoiceProps<T>): ReactElement {
  return (
    <ToggleGroup.Root
      type="single"
      className="ml-segmented"
      aria-label={label}
      value={String(value)}
      onValueChange={(next) => {
        // Radix reports "" when the pressed item is pressed again; a choice always keeps a value.
        const option = options.find((candidate) => String(candidate.value) === next);
        if (option) onChange(option.value);
      }}
      data-testid={testId}
    >
      {options.map((option) => (
        <ToggleGroup.Item key={String(option.value)} value={String(option.value)} className="ml-segmented__item">
          {option.label}
        </ToggleGroup.Item>
      ))}
    </ToggleGroup.Root>
  );
}

/** A drop-down list, for choices that do not fit in a row. */
export function Select<T extends string | number>({ label, value, options, onChange, testId }: ChoiceProps<T>): ReactElement {
  return (
    <RadixSelect.Root
      value={String(value)}
      onValueChange={(next) => {
        const option = options.find((candidate) => String(candidate.value) === next);
        if (option) onChange(option.value);
      }}
    >
      <RadixSelect.Trigger className="ml-select__trigger" aria-label={label} title={label} data-testid={testId}>
        <RadixSelect.Value />
        <RadixSelect.Icon>
          <ChevronIcon />
        </RadixSelect.Icon>
      </RadixSelect.Trigger>
      <RadixSelect.Portal>
        <RadixSelect.Content className="ml-select__content" position="popper" sideOffset={readTheme().space2}>
          <RadixSelect.Viewport>
            {options.map((option) => (
              <RadixSelect.Item key={String(option.value)} value={String(option.value)} className="ml-select__item">
                <RadixSelect.ItemText>{option.label}</RadixSelect.ItemText>
              </RadixSelect.Item>
            ))}
          </RadixSelect.Viewport>
        </RadixSelect.Content>
      </RadixSelect.Portal>
    </RadixSelect.Root>
  );
}

/** A label followed by its control. */
export function Field({ label, children }: { label: string; children: ReactNode }): ReactElement {
  return (
    <label className="ml-field">
      <span>{label}</span>
      {children}
    </label>
  );
}

/** What a help popover says: a title and headed paragraphs (what it shows, how to read it, units…). */
export interface HelpContent {
  title: string;
  sections: ReadonlyArray<{ heading: string; text: string }>;
}

/** The "?" of a panel. Uncontrolled by default; `open` and `onOpenChange` let a shortcut open it. */
export function HelpButton({
  label,
  content,
  open,
  onOpenChange,
}: {
  label: string;
  content: HelpContent;
  open?: boolean;
  onOpenChange?(open: boolean): void;
}): ReactElement {
  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger asChild>
        <button type="button" className="ml-btn ml-btn--icon" aria-label={label} title={label} data-testid="help">
          <HelpIcon />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content className="ml-popover" side="bottom" align="end" sideOffset={readTheme().space2} collisionPadding={readTheme().space4}>
          <p className="ml-popover__title">{content.title}</p>
          {content.sections.map((section) => (
            <div key={section.heading}>
              <p className="ml-popover__heading">{section.heading}</p>
              <p className="ml-popover__text">{section.text}</p>
            </div>
          ))}
          <Popover.Arrow className="ml-popover__arrow" />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** A one-line text box with its accessible name. */
export function TextField({
  label,
  value,
  onChange,
  onSubmit,
  placeholder,
  width = "md",
  type = "text",
  testId,
}: {
  label: string;
  value: string;
  onChange(value: string): void;
  onSubmit?(): void;
  placeholder?: string;
  width?: "sm" | "md" | "lg";
  type?: "text" | "url" | "number";
  testId?: string;
}): ReactElement {
  return (
    <input
      className={`ml-input ml-input--${width}`}
      type={type}
      aria-label={label}
      title={label}
      value={value}
      placeholder={placeholder}
      spellCheck={false}
      onChange={(event) => onChange(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter" && onSubmit) {
          event.preventDefault();
          onSubmit();
        }
      }}
      data-testid={testId}
    />
  );
}
