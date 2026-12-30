"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { useRef } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { clsx } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...values: Array<string | false | null | undefined>) {
  return twMerge(clsx(values));
}

const buttonStyles = cva(
  "inline-flex min-h-11 scroll-mb-[calc(var(--sylvia-nav-height)+var(--sylvia-safe-bottom)+2rem)] items-center justify-center gap-2 rounded-full px-4 py-2 text-sm font-semibold transition disabled:cursor-not-allowed disabled:opacity-50",
  {
    variants: {
      tone: {
        primary: "bg-terracotta text-cream hover:bg-terracotta-deep",
        quiet: "bg-paper text-espresso ring-1 ring-line hover:bg-blush",
        sage: "bg-sage text-cream hover:brightness-110",
        danger: "bg-espresso text-cream",
      },
    },
    defaultVariants: { tone: "primary" },
  },
);

export function Button({
  tone,
  className,
  ref,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & VariantProps<typeof buttonStyles> & { ref?: React.Ref<HTMLButtonElement> }) {
  return <button ref={ref} className={cn(buttonStyles({ tone }), className)} {...props} />;
}

export function Field({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint?: string;
  error?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="grid gap-1.5 text-sm font-medium text-espresso">
      <label className="grid gap-1.5">
        <span>{label}</span>
        {children}
      </label>
      {hint ? <span className="font-normal text-ink">{hint}</span> : null}
      {error ? <span className="font-normal text-terracotta">{error}</span> : null}
    </div>
  );
}

export const controlClass =
  "min-h-11 w-full rounded-2xl border border-line bg-paper px-3 text-espresso outline-none";

export function Badge({
  children,
  tone = "honey",
}: {
  children: React.ReactNode;
  tone?: "honey" | "sage" | "terracotta" | "line";
}) {
  const tones = {
    honey: "bg-honey/40 text-espresso",
    sage: "bg-sage/15 text-sage",
    terracotta: "bg-terracotta/12 text-terracotta",
    line: "bg-blush text-ink",
  };
  return <span className={cn("inline-flex min-h-7 items-center rounded-full px-2.5 text-xs font-semibold", tones[tone])}>{children}</span>;
}

export function Panel({ children, className }: { children: React.ReactNode; className?: string }) {
  return <section className={cn("rounded-[22px] border border-line bg-paper p-4 shadow-[0_12px_30px_rgb(53_37_30/6%)]", className)}>{children}</section>;
}

export function PageIntro({ eyebrow, title, text }: { eyebrow: string; title: string; text: string }) {
  return (
    <header className="mb-4">
      <p className="text-xs font-semibold tracking-[0.16em] text-terracotta uppercase">{eyebrow}</p>
      <h1 className="mt-1 font-display text-3xl font-semibold tracking-tight text-espresso">{title}</h1>
      <p className="mt-2 max-w-2xl text-sm leading-6 text-ink">{text}</p>
    </header>
  );
}

export function ConfirmDialog({
  open,
  title,
  text,
  confirmLabel,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  text: string;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const confirmRef = useRef<HTMLButtonElement>(null);
  return (
    <Dialog.Root open={open} onOpenChange={(next) => { if (!next) onCancel(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-espresso/40" />
        <Dialog.Content
          className="fixed top-1/2 left-1/2 z-50 grid w-[min(24rem,calc(100%-2rem))] -translate-x-1/2 -translate-y-1/2 gap-3 rounded-[22px] bg-cream p-4"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            confirmRef.current?.focus();
          }}
        >
          <Dialog.Title className="font-display text-2xl">{title}</Dialog.Title>
          <Dialog.Description className="text-sm text-ink">{text}</Dialog.Description>
          <div className="flex gap-2">
            <Button ref={confirmRef} type="button" onClick={onConfirm}>{confirmLabel}</Button>
            <Dialog.Close asChild>
              <Button type="button" tone="quiet">Cancel</Button>
            </Dialog.Close>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function StatusBlock({
  title,
  text,
  action,
}: {
  title: string;
  text: string;
  action?: React.ReactNode;
}) {
  return (
    <Panel className="grid gap-3">
      <h2 className="font-display text-2xl">{title}</h2>
      <p className="text-sm leading-6 text-ink">{text}</p>
      {action}
    </Panel>
  );
}
