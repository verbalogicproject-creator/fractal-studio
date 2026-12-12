import React, { useEffect, useId, useRef } from "react";

export type QuickEdit = {
  title: string;
  label: string;
} & (
  { kind: "text"; value: string; maxLength: number; apply: (value: string) => void }
  | { kind: "number"; value: number; min: number; max: number; step: number | "any"; apply: (value: number) => void }
);

export function QuickEditDialog({ edit, close }: { edit: QuickEdit; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const title = useId();
  useEffect(() => {
    dialog.current?.showModal();
    input.current?.select();
  }, []);
  return <dialog ref={dialog} className="composer-quick-edit" aria-labelledby={title} onCancel={close}>
    <form onSubmit={event => {
      event.preventDefault();
      const field = input.current!;
      if (edit.kind === "text") {
        const value = field.value.trim();
        if (!value) { field.setCustomValidity("Enter a name"); field.reportValidity(); return; }
        close();
        edit.apply(value);
      } else {
        const value = field.valueAsNumber;
        if (!Number.isFinite(value)) return;
        close();
        edit.apply(value);
      }
    }}>
      <h2 id={title}>{edit.title}</h2>
      <label>{edit.label}<input ref={input} autoFocus required defaultValue={edit.value}
        onInput={event => event.currentTarget.setCustomValidity("")}
        {...(edit.kind === "number" ? { type: "number", min: edit.min, max: edit.max, step: edit.step } : { maxLength: edit.maxLength })}/>
      </label>
      <div><button type="button" onClick={close}>Cancel</button><button type="submit">Apply</button></div>
    </form>
  </dialog>;
}
