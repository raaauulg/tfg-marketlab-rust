// Small controls of the Laboratorio's forms: a number field with its unit, written and read in the interface
// language, and a labelled row of a form.

import { useEffect, useState, type ReactElement, type ReactNode } from "react";
import { useI18n } from "../../i18n";

/** Reads a number typed with either decimal separator, grouping spaces and a typographic minus. */
export function parseLocaleNumber(text: string): number {
  const clean = text.replace(/[\s ]/g, "").replace(/−/g, "-").replace(/,/g, ".");
  return clean === "" || clean === "-" ? Number.NaN : Number(clean);
}

export interface NumberFieldProps {
  label: string;
  value: number;
  decimals: number;
  unit?: string;
  onChange(value: number): void;
  disabled?: boolean;
  invalid?: boolean;
  testId?: string;
  /** Show a plus sign on positive values (a shift of the perpetual). */
  signed?: boolean;
}

/** A number field with its unit inside the frame, as the design draws them («5,00 BTC»). */
export function NumberField({ label, value, decimals, unit, onChange, disabled, invalid, testId, signed }: NumberFieldProps): ReactElement {
  const { fmt } = useI18n();
  const shown = Number.isFinite(value) ? (signed ? fmt.signed(value, decimals) : fmt.fixed(value, decimals)) : "";
  const [text, setText] = useState(shown);
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (!editing) setText(shown);
  }, [shown, editing]);
  const commit = (): void => {
    setEditing(false);
    onChange(parseLocaleNumber(text));
  };
  return (
    <span className={`ml-lab-number${invalid ? " ml-lab-number--invalid" : ""}`} data-disabled={disabled || undefined}>
      <input
        className="ml-lab-number__input"
        aria-label={label}
        title={label}
        value={editing ? text : shown}
        disabled={disabled}
        spellCheck={false}
        inputMode="decimal"
        size={Math.max(4, (editing ? text : shown).length + 1)}
        onFocus={() => {
          setEditing(true);
          setText(shown);
        }}
        onChange={(event) => setText(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") (event.target as HTMLInputElement).blur();
        }}
        aria-invalid={invalid || undefined}
        data-testid={testId}
      />
      {unit && <span className="ml-lab-number__unit">{unit}</span>}
    </span>
  );
}

/** A row of a form: its name on the left, its controls on the right, and an error under them. */
export function FormRow({ label, children, error }: { label: string; children: ReactNode; error?: string | null }): ReactElement {
  return (
    <div className="ml-lab-row">
      <span className="ml-lab-row__label">{label}</span>
      <div className="ml-lab-row__controls">{children}</div>
      {error && (
        <span className="ml-lab-row__error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}
