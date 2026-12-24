"use client";

import { Field, FieldDescription, FieldError, FieldLabel } from "@rampart/ui/components/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@rampart/ui/components/select";
import { Textarea } from "@rampart/ui/components/textarea";
import { ACCEPT_DEFAULT_DAYS } from "@rampart/shared";
import { useState } from "react";

const DAY_OPTIONS = [
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days" },
  { value: "180", label: "180 days" },
  { value: "365", label: "365 days (maximum)" },
];

/** Said wherever a finding about secrets in an image is accepted. */
export const ONLY_THESE_SECRETS = "Accepting covers the secrets found now: if a later image has another one, the finding opens again.";

/** The reason and expiry of an accepted risk, for one finding or many. */
export function useAcceptFields(initialReason = "") {
  const [reason, setReason] = useState(initialReason);
  const [days, setDays] = useState(String(ACCEPT_DEFAULT_DAYS));
  const [error, setError] = useState<string | null>(null);
  return {
    /** What to send, or null (and an error under the reason) when it's too short. */
    read: () => {
      if (reason.trim().length < 10) {
        setError("Explain why the risk is acceptable (at least 10 characters)");
        return null;
      }
      return { reason: reason.trim(), days: Number(days) };
    },
    fail: setError,
    fields: (
      <>
        <Field data-invalid={Boolean(error)}>
          <FieldLabel htmlFor="accept-reason">Reason</FieldLabel>
          <Textarea
            id="accept-reason"
            value={reason}
            onChange={(e) => {
              setReason(e.target.value);
              setError(null);
            }}
            rows={4}
            placeholder="Why is this acceptable here, and what limits the risk?"
            autoFocus
          />
          {error && <FieldError>{error}</FieldError>}
        </Field>
        <Field>
          <FieldLabel htmlFor="accept-days">Expires after</FieldLabel>
          <Select items={DAY_OPTIONS} value={days} onValueChange={(v) => setDays(String(v))}>
            <SelectTrigger id="accept-days" size="sm" className="w-48">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {DAY_OPTIONS.map((o) => (
                <SelectItem key={o.value} value={o.value}>
                  {o.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <FieldDescription>Until {new Date(Date.now() + Number(days) * 86_400_000).toLocaleDateString()}.</FieldDescription>
        </Field>
      </>
    ),
  };
}
