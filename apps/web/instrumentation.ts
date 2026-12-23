import type { Instrumentation } from "next";
import { requestErrorEntry } from "@/lib/request-error";

/** Next calls this for every error of the UI server: a page, a layout or a route handler that fails. */
export const onRequestError: Instrumentation.onRequestError = (error, request, context) => {
  console.error(requestErrorEntry(error, request, context));
};
