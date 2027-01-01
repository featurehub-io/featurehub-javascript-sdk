import { fhLog } from "./feature_hub_config";

/**
 * Closes what the application supplied: each once, though one of them fails or closes the config again itself. The
 * list is emptied first.
 */
export function closeAll<T>(supplied: T[], close: (one: T) => unknown): void {
  supplied.splice(0).forEach((one) => {
    const failed = (e: unknown) => fhLog.error("failed to close", e);
    try {
      // it may be asynchronous, though its type does not say so
      Promise.resolve(close(one)).catch(failed);
    } catch (e) {
      failed(e);
    }
  });
}
