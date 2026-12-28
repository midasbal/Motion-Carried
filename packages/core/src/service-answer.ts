/**
 * What a network service's failed answer says to a person. One function makes the sentence, so a
 * Horizon or an RPC that answered with an error reads the same on every page, in every result and
 * on the command line: the service, the status, and that the fault is the service's, not the
 * treasury's. The service's own words ("Internal Server Error") are never the message.
 */

/** The statuses that are an answer about the thing asked (not found, a bad request) and keep their own words. */
const OWN_ANSWER = new Set([400, 404]);

/** The one sentence for a service that answered with an error status. */
export function serviceStatusSentence(service: string, status: number): string {
  return `${service} answered HTTP ${status}, a fault of that service and not a problem with your treasury, so this could not be read from it.`;
}

/** True for an HTTP status whose answer is the service failing, not an answer about the thing asked. */
export const isServiceFault = (status: number): boolean => status >= 400 && !OWN_ANSWER.has(status);

/** The HTTP status of a failed request made with the SDK's HTTP client, or undefined when the error is not one. */
export function httpStatusOf(e: unknown): number | undefined {
  const status = (e as { response?: { status?: unknown } } | undefined)?.response?.status;
  return typeof status === "number" ? status : undefined;
}

/**
 * The error of a failed request to `service`, in its one sentence when the service itself failed
 * (a server error, too many requests, a refusal), and the error as it was when the answer was
 * about the thing asked (not found, a bad request) or when nothing came back.
 */
export function asServiceFailure(service: string, e: unknown): unknown {
  const status = httpStatusOf(e);
  if (status === undefined || !isServiceFault(status)) return e;
  // The response stays on the error so code that reads the status of a failure still can.
  return Object.assign(new Error(serviceStatusSentence(service, status), { cause: e }), {
    serviceStatus: status,
    response: (e as { response?: unknown }).response,
  });
}
