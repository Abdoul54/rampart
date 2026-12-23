import { notFound } from "next/navigation";

/** Every address no page answers: the app's own not-found page, with the sidebar, instead of Next's. */
export default function MissingPage() {
  notFound();
}
