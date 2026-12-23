"use client";

import { BULK_DISABLE_WORD, type UserSummary } from "@rampart/shared";
import { ConfirmDestructiveDialog } from "@rampart/ui/components/confirm-destructive-dialog";
import { useQueryClient } from "@tanstack/react-query";
import { UserXIcon } from "lucide-react";
import { useState } from "react";
import { BulkBar } from "@/components/bulk/bar";
import { AffectedLists, NothingToDoDialog } from "@/components/bulk/dialogs";
import { useBulk } from "@/components/bulk/provider";
import { countOf, disableUsers, partition } from "@/lib/bulk";
import { useMe } from "@/lib/permissions";
import type { Selection } from "@/lib/selection";
import { userKeys } from "@/lib/users";

const rowOf = (u: UserSummary) => ({ key: u.id, name: u.email });

/** Disable the users picked in the list. */
export function DisableBar({ selection, users }: { selection: Selection; /** The users on screen. */ users: UserSummary[] }) {
  const me = useMe();
  const bulk = useBulk();
  const queryClient = useQueryClient();
  const [asking, setAsking] = useState<UserSummary[] | null>(null);
  const { takes, leaves } = partition(asking ?? [], (u) => (u.id === me.user.id ? "Your own account" : u.status === "disabled" ? "Already disabled" : null));

  const left = leaves.map((l) => ({ ...rowOf(l.item), note: l.reason }));

  return (
    <>
      <BulkBar
        of="users"
        selection={selection}
        shown={users.map((u) => u.id)}
        actions={[
          {
            label: "Disable…",
            icon: <UserXIcon data-icon="inline-start" />,
            destructive: true,
            onClick: () => setAsking(users.filter((u) => selection.ids.has(u.id))),
          },
        ]}
      />
      {asking && takes.length === 0 && <NothingToDoDialog kind="users.disable" leaves={left} onClose={() => setAsking(null)} />}
      {asking && takes.length > 0 && (
        <ConfirmDestructiveDialog
          open
          onOpenChange={(open) => !open && setAsking(null)}
          title={`Disable ${countOf("users.disable", takes.length)}?`}
          description="They are signed out everywhere, open terminals and log streams close, and unused invite or reset links stop working. Their audit history stays. You can enable them again later."
          confirmName={BULK_DISABLE_WORD}
          actionLabel={`Disable ${countOf("users.disable", takes.length)}`}
          onConfirm={async () => {
            const result = await disableUsers(takes.map((u) => ({ id: u.id, name: u.email })));
            void queryClient.invalidateQueries({ queryKey: userKeys.all });
            selection.clear();
            bulk.report("users.disable", result);
          }}
        >
          <AffectedLists kind="users.disable" takes={takes.map(rowOf)} leaves={left} />
        </ConfirmDestructiveDialog>
      )}
    </>
  );
}
