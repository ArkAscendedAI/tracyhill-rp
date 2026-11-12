export type ToggleProps = {
  checked: boolean;
  onChange: (next: boolean) => void;
  /** What the switch turns on, for screen readers (aria-label). */
  label: string;
  disabled?: boolean;
};

/** An on and off switch: a button with role="switch" showing a knob and the word On or Off (.eng-switch in base.css). */
export function Toggle({ checked, onChange, label, disabled }: ToggleProps) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} className={`eng-switch${checked ? " is-on" : ""}`} onClick={() => onChange(!checked)} disabled={disabled}>
      <span className="eng-switch-knob" aria-hidden="true" />
      <span className="eng-switch-text" aria-hidden="true">{checked ? "On" : "Off"}</span>
    </button>
  );
}
