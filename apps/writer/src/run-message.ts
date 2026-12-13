// What the status line says when an agent run stops. No DOM.

/** The message for a run that threw: "Cancelled." when the person cancelled it (a provider reports that as an abort error), else the error's own text. */
export function messageForFailure(error: unknown, wasCancelled: boolean): string {
  if (wasCancelled) return "Cancelled.";
  return error instanceof Error && error.message !== "" ? error.message : "Something went wrong.";
}
