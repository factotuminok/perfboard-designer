import {cx} from "../lib/class-names";

// A row of buttons, one of them on: a choice between a few options (perfboard or stripboard…).
interface SegmentedControlProps<T extends string> {
  id?: string;
  options: {value: T; label: string; title?: string}[];
  value: T;
  onChange: (value: T) => void;
  hidden?: boolean;
  className?: string;
  // What the choice is of, for where no words beside it say.
  label?: string;
}

export function SegmentedControl<T extends string>({id, options, value, onChange, hidden, className, label}: SegmentedControlProps<T>) {
  return (
    <div className={cx("board-switch", className)} id={id} hidden={hidden} role={label ? "group" : undefined} aria-label={label}>
      {options.map(option => (
        <button key={option.value} type="button" title={option.title} aria-pressed={option.value === value} className={cx(option.value === value && "active-mode")} onClick={() => onChange(option.value)}>
          {option.label}
        </button>
      ))}
    </div>
  );
}
