import { CHANNEL_TYPE_LABELS, CHANNEL_TYPES, type ChannelType } from "@rampart/shared";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import Link from "next/link";
import { PageHeader } from "@/components/shell/page-header";
import { FOCUS_ROW } from "@rampart/ui/lib/focus";
import { cn } from "@rampart/ui/lib/utils";

const TYPE_HINT: Record<ChannelType, string> = {
  webhook: "A signed JSON POST to your own endpoint",
  slack: "An Incoming Webhook in a Slack channel",
  discord: "A channel webhook in a Discord server",
  ntfy: "Push to phones and desktops via ntfy.sh or your own server",
  gotify: "Push via your own Gotify server",
  telegram: "A bot message to a chat, group or channel",
  email: "Mail through your SMTP server",
};

/** New channel, step one: pick where it sends. */
export function ChannelTypePicker() {
  return (
    <>
      <PageHeader title="Add notification channel" />
      <div className="flex-1 overflow-y-auto">
        <div className="flex h-10 touch:h-11 items-center border-b border-row-divider px-4 text-xs text-muted-foreground">
          <Link href="/settings/notifications" className="inline-flex items-center gap-1 hover:text-foreground">
            <ChevronLeftIcon className="size-3.5" aria-hidden="true" />
            Notifications
          </Link>
        </div>
        <ul aria-label="Channel types">
          {CHANNEL_TYPES.map((t) => (
            <li key={t}>
              <Link
                href={`/settings/notifications/new?type=${t}`}
                className={cn("flex h-10 touch:h-11 items-center gap-4 border-b border-row-divider px-4 text-sm hover:bg-group-header/60", FOCUS_ROW)}
              >
                <span className="w-32 shrink-0 text-foreground">{CHANNEL_TYPE_LABELS[t]}</span>
                <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{TYPE_HINT[t]}</span>
                <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              </Link>
            </li>
          ))}
        </ul>
      </div>
    </>
  );
}
