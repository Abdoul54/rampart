"use client";

import { type GrantInput, ROLE_DEFINITIONS, ROLES, type Role } from "@rampart/shared";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@rampart/ui/components/select";
import { useQuery } from "@tanstack/react-query";
import { environmentsQuery } from "@/lib/environments";
import { ROLE_LABEL } from "@/lib/users";

const ALL = "__all__";

/** Role + scope pickers for one grant. */
export function GrantFields({
  value,
  onChange,
  disabled,
  label,
  environmentName,
}: {
  value: GrantInput;
  onChange: (next: GrantInput) => void;
  disabled?: boolean;
  /** Accessible name prefix, e.g. "Grant 1". */
  label: string;
  /**
   * The saved grant's environment name: the label until the environments list
   * loads, so the server render and the first client render show the same text.
   */
  environmentName?: string | null;
}) {
  const { data: environments = [] } = useQuery(environmentsQuery());
  const roleItems = ROLES.map((r) => ({ value: r, label: ROLE_LABEL[r] }));
  const scopeItems = [{ value: ALL, label: "All environments" }, ...environments.map((e) => ({ value: e.id, label: e.name }))];
  if (value.environmentId && environmentName && !scopeItems.some((i) => i.value === value.environmentId))
    scopeItems.push({ value: value.environmentId, label: environmentName });
  return (
    <div className="flex min-w-0 flex-1 gap-2 max-md:basis-full">
      <Select items={roleItems} value={value.role} disabled={disabled ?? false} onValueChange={(v) => onChange({ ...value, role: v as Role })}>
        <SelectTrigger size="sm" className="w-32" aria-label={`${label} role`}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {roleItems.map((i) => (
            <SelectItem key={i.value} value={i.value} title={ROLE_DEFINITIONS[i.value].description}>
              {i.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Select
        items={scopeItems}
        value={value.environmentId ?? ALL}
        disabled={disabled ?? false}
        onValueChange={(v) => onChange({ ...value, environmentId: v === ALL ? null : String(v) })}
      >
        <SelectTrigger size="sm" className="min-w-0 flex-1" aria-label={`${label} scope`}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {scopeItems.map((i) => (
            <SelectItem key={i.value} value={i.value}>
              <span className={i.value === ALL ? "" : "font-mono text-xs"}>{i.label}</span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
