// Base controls shared by the bars and the panels. Two sizes: the controls of a panel header (18 px, 10 px
// type) and the controls of the top bars (24 px, 11 px type).

import { Popover, Select as RadixSelect, ToggleGroup } from "radix-ui";
import type { ReactElement, ReactNode } from "react";
import { ChevronIcon, CloseIcon, InfoIcon } from "./icons";
import { readTheme } from "./theme";
import "./controls.css";

export type ControlSize = "panel" | "bar";

export interface ButtonProps {
  /** Accessible name; also the tooltip. Required for icon-only buttons. */
  label: string;
  children?: ReactNode;
  icon?: ReactNode;
  pressed?: boolean;
  disabled?: boolean;
  onClick(): void;
  testId?: string;
  size?: ControlSize;
  /** `primary`: the accent frame of the main action; `ghost`: no frame, for the icons of a header. */
  variant?: "default" | "primary" | "ghost";
  /** Tooltip when it must say more than the accessible name (a shortcut, why it is disabled). */
  title?: string;
}

export function Button({ label, children, icon, pressed, disabled, onClick, testId, size = "panel", variant = "default", title }: ButtonProps): ReactElement {
  const classes = ["ml-btn", `ml-btn--${size}`];
  if (children === undefined) classes.push("ml-btn--icon");
  if (variant !== "default") classes.push(`ml-btn--${variant}`);
  return (
    <button
      type="button"
      className={classes.join(" ")}
      aria-label={label}
      title={title ?? label}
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
  size?: ControlSize;
}

/** A row of mutually exclusive options. */
export function Segmented<T extends string | number>({ label, value, options, onChange, testId, size = "panel" }: ChoiceProps<T>): ReactElement {
  return (
    <ToggleGroup.Root
      type="single"
      className={`ml-segmented ml-segmented--${size}`}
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

/**
 * A choice that is a row of keys while the header of its panel has room and a drop-down list once it has not
 * (the header sets `data-compact`, see `useHeaderFit`). Both are rendered; the style sheet shows one.
 */
export function Choice<T extends string | number>(props: ChoiceProps<T> & { prefix?: string; keys?: readonly Option<T>[] }): ReactElement {
  const { keys, ...rest } = props;
  return (
    <span className="ml-choice">
      <span className="ml-choice__wide">
        <Segmented<T> {...rest} options={keys ?? rest.options} />
      </span>
      <span className="ml-choice__narrow">
        <Select<T> {...rest} testId={rest.testId ? `${rest.testId}-menu` : undefined} />
      </span>
    </span>
  );
}

/**
 * A drop-down list, for choices that do not fit in a row. `prefix` is a name written inside the button before
 * the value, in muted ink («Ventana 3 min»), the way the design labels its menus.
 */
export function Select<T extends string | number>({
  label,
  value,
  options,
  onChange,
  testId,
  size = "panel",
  prefix,
}: ChoiceProps<T> & { prefix?: string }): ReactElement {
  return (
    <RadixSelect.Root
      value={String(value)}
      onValueChange={(next) => {
        const option = options.find((candidate) => String(candidate.value) === next);
        if (option) onChange(option.value);
      }}
    >
      <RadixSelect.Trigger className={`ml-select__trigger ml-select__trigger--${size}`} aria-label={label} title={label} data-testid={testId}>
        {prefix !== undefined && <span className="ml-select__prefix">{prefix}</span>}
        <span className="ml-select__value">
          <RadixSelect.Value />
        </span>
        <RadixSelect.Icon className="ml-select__icon">
          <ChevronIcon size={size === "bar" ? 10 : 9} />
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

/** A keyboard key, as the help and the menus write it. */
export function Kbd({ children }: { children: ReactNode }): ReactElement {
  return <kbd className="ml-kbd">{children}</kbd>;
}

/** What a help popover says: a title and headed paragraphs (what it shows, how to read it, units…). */
export interface HelpContent {
  title: string;
  /** Muted words after the title («ayuda del panel»). */
  subtitle?: string;
  /** `note` paragraphs are set apart in a box with an information icon. */
  sections: ReadonlyArray<{ heading: string; text: string; note?: boolean }>;
  /** Links at the foot (to the glossary). */
  links?: ReadonlyArray<{ label: string; onSelect(): void }>;
  /**
   * Terms of the glossary the help speaks of: the first time each one's name appears in the text it becomes a
   * link, and all of them are listed under `termsHeading`.
   */
  terms?: ReadonlyArray<{ id: string; label: string; onSelect(): void }>;
  termsHeading?: string;
  /** Right side of the foot: how to open and close it. */
  hint?: ReactNode;
  /** Accessible name of the close button. */
  closeLabel?: string;
}

type Term = NonNullable<HelpContent["terms"]>[number];

/** A paragraph of help with the first mention of each term not yet linked turned into a link to the glossary. */
function linkTerms(text: string, terms: readonly Term[], linked: Set<string>): ReactNode {
  const out: ReactNode[] = [];
  let rest = text;
  let key = 0;
  for (;;) {
    let best: { at: number; length: number; term: Term } | null = null;
    for (const term of terms) {
      if (linked.has(term.id) || term.label === "") continue;
      const escaped = term.label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu").exec(rest);
      if (match && (!best || match.index < best.at)) best = { at: match.index, length: match[0].length, term };
    }
    if (!best) break;
    out.push(rest.slice(0, best.at));
    const { term } = best;
    out.push(
      <button key={key++} type="button" className="ml-link ml-help__term" onClick={term.onSelect}>
        {rest.slice(best.at, best.at + best.length)}
      </button>,
    );
    linked.add(term.id);
    rest = rest.slice(best.at + best.length);
  }
  out.push(rest);
  return out;
}

/** The body of a help popover; also used by the help that a top bar button opens. */
export function HelpBody({ content, onClose }: { content: HelpContent; onClose?(): void }): ReactElement {
  const terms = content.terms ?? [];
  const linked = new Set<string>();
  return (
    <>
      <div className="ml-help__head">
        <span className="ml-help__mark" aria-hidden="true">
          ?
        </span>
        <h3 className="ml-help__title">{content.title}</h3>
        {content.subtitle && <span className="ml-help__subtitle">{content.subtitle}</span>}
        <span className="ml-help__spacer" />
        {onClose && (
          <button type="button" className="ml-help__close" aria-label={content.closeLabel ?? ""} title={content.closeLabel} onClick={onClose}>
            <CloseIcon size={12} />
          </button>
        )}
      </div>
      <div className="ml-help__body">
        {content.sections.map((section) =>
          section.note ? (
            <div key={section.heading} className="ml-help__note">
              <InfoIcon size={14} />
              <div>
                <h4 className="ml-help__heading ml-help__heading--note">{section.heading}</h4>
                <p className="ml-help__text">{linkTerms(section.text, terms, linked)}</p>
              </div>
            </div>
          ) : (
            <div key={section.heading} className="ml-help__section">
              <h4 className="ml-help__heading">{section.heading}</h4>
              <p className="ml-help__text">{linkTerms(section.text, terms, linked)}</p>
            </div>
          ),
        )}
        {terms.length > 0 && (
          <div className="ml-help__section" data-testid="help-terms">
            {content.termsHeading && <h4 className="ml-help__heading">{content.termsHeading}</h4>}
            <p className="ml-help__text ml-help__terms">
              {terms.map((term, i) => (
                <span key={term.id}>
                  {i > 0 && " · "}
                  <button type="button" className="ml-link" onClick={term.onSelect} data-term={term.id}>
                    {term.label}
                  </button>
                </span>
              ))}
            </p>
          </div>
        )}
      </div>
      {(content.links?.length || content.hint) && (
        <div className="ml-help__foot">
          {content.links?.map((link) => (
            <button key={link.label} type="button" className="ml-link" onClick={link.onSelect}>
              {link.label}
            </button>
          ))}
          <span className="ml-help__spacer" />
          {content.hint && <span className="ml-help__hint">{content.hint}</span>}
        </div>
      )}
    </>
  );
}

/** The «?» of a panel. Uncontrolled by default; `open` and `onOpenChange` let a shortcut open it. */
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
  const theme = readTheme();
  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger asChild>
        <button type="button" className="ml-icon-btn ml-icon-btn--help" aria-label={label} title={label} data-testid="help">
          ?
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content className="ml-help" side="bottom" align="end" sideOffset={theme.space2} collisionPadding={theme.space4} data-testid="help-popover">
          <HelpBody content={content} onClose={onOpenChange ? () => onOpenChange(false) : undefined} />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** An icon-only button of a header (20 px, no frame). */
export function IconButton({
  label,
  children,
  onClick,
  pressed,
  testId,
  title,
}: {
  label: string;
  children: ReactNode;
  onClick(): void;
  pressed?: boolean;
  testId?: string;
  title?: string;
}): ReactElement {
  return (
    <button type="button" className="ml-icon-btn" aria-label={label} title={title ?? label} aria-pressed={pressed} onClick={onClick} data-testid={testId}>
      {children}
    </button>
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
