/**
 * Title and description of an auth page. `shortScreens: "hide"` drops a
 * description that only adds context (not instructions) on screens under
 * 700px tall, so the form fits without scrolling.
 */
export function AuthHeading({
  title,
  description,
  shortScreens = "show",
}: {
  title: string;
  description?: string;
  shortScreens?: "show" | "hide";
}) {
  return (
    <div className="flex flex-col gap-1">
      <h1 className="text-lg font-medium text-foreground">{title}</h1>
      {description && (
        <p className={shortScreens === "hide" ? "text-sm text-muted-foreground [@media(max-height:700px)]:hidden" : "text-sm text-muted-foreground"}>
          {description}
        </p>
      )}
    </div>
  );
}
