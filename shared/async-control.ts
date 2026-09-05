/** Collapse concurrent refresh requests into one in-flight call plus a trailing
 * refresh. All callers await the freshest result; no update event is dropped. */
export function coalesceAsync(task: () => Promise<void>) {
  let inFlight: Promise<void> | null = null;
  let requested = false;
  return () => {
    requested = true;
    if (!inFlight) {
      inFlight = Promise.resolve().then(async () => {
        try {
          do {
            requested = false;
            await task();
          } while (requested);
        } finally { inFlight = null; }
      });
    }
    return inFlight;
  };
}
