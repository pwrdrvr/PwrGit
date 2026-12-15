export function ForkBranchOption({ checked, disabled, onChange }: {
  checked: boolean;
  disabled: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <label className={`fork-option${checked ? " is-on" : ""}`}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span>
        <strong>Copy the default branch only</strong>
        <small>Leave unchecked to copy all branches into the new fork.</small>
      </span>
    </label>
  );
}
