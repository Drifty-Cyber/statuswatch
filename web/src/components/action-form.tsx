"use client";

import { useActionState, type ReactNode } from "react";

export type FormState = { error?: string; notice?: string };

type Props = {
  action: (prev: FormState, formData: FormData) => Promise<FormState>;
  children?: ReactNode;
  submitLabel: string;
  className?: string;
  buttonClassName?: string;
  /** Ask before submitting (destructive actions). */
  confirm?: string;
};

export function ActionForm({ action, children, submitLabel, className, buttonClassName, confirm }: Props) {
  const [state, formAction, pending] = useActionState(action, {});

  return (
    <form
      action={formAction}
      className={className ?? "flex flex-col gap-3"}
      onSubmit={(event) => {
        if (confirm && !window.confirm(confirm)) event.preventDefault();
      }}
    >
      {children}
      {state.error ? (
        <p role="alert" className="text-sm text-down">
          {state.error}
        </p>
      ) : null}
      {state.notice ? (
        <p role="status" className="break-all text-sm text-up">
          {state.notice}
        </p>
      ) : null}
      <div>
        <button
          type="submit"
          disabled={pending}
          className={buttonClassName ?? "rounded-md bg-foreground px-4 py-2 text-sm font-medium text-background disabled:opacity-60"}
        >
          {pending ? "Working..." : submitLabel}
        </button>
      </div>
    </form>
  );
}
