"use client"

import * as React from "react"
import { Button } from "@rampart/ui/components/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@rampart/ui/components/dialog"
import { Field, FieldError, FieldLabel } from "@rampart/ui/components/field"
import { Input } from "@rampart/ui/components/input"
import { Spinner } from "@rampart/ui/components/spinner"

/**
 * Required before any destructive action (CLAUDE.md, UI design): the user must
 * type the exact name of the thing being removed. The server checks it too.
 */
export function ConfirmDestructiveDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmName,
  actionLabel,
  onConfirm,
  disabled = false,
  children,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description: React.ReactNode
  /** The exact text the user has to type. */
  confirmName: string
  actionLabel: string
  /** Receives the typed name; throw to show an error and keep the dialog open. */
  onConfirm: (typedName: string) => Promise<void>
  /** Nothing to do as things stand (the children say why). */
  disabled?: boolean
  /** Extra options shown above the name field (e.g. checkboxes). */
  children?: React.ReactNode
}) {
  const [typed, setTyped] = React.useState("")
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const inputId = React.useId()

  React.useEffect(() => {
    if (open) {
      setTyped("")
      setError(null)
      setPending(false)
    }
  }, [open])

  const matches = typed === confirmName

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (!matches || pending || disabled) return
    setPending(true)
    setError(null)
    try {
      await onConfirm(typed)
      onOpenChange(false)
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong")
      setPending(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={submit} className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          {children}
          <Field data-invalid={Boolean(error)}>
            <FieldLabel htmlFor={inputId}>
              Type <span className="font-mono text-foreground">{confirmName}</span> to confirm
            </FieldLabel>
            <Input
              id={inputId}
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              autoFocus
              className="font-mono"
            />
            {/* Docker errors carry 64-character ids: let them wrap inside the dialog. */}
            {error && <FieldError className="wrap-anywhere">{error}</FieldError>}
          </Field>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="destructive" disabled={!matches || pending || disabled}>
              {pending && <Spinner data-icon="inline-start" />}
              {actionLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
