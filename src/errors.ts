/** A problem with the command, its files or the input CSV. Reported without a stack trace, exit code 2. */
export class ConfigError extends Error {
  override name = "ConfigError";
}

/** A non-2xx response. Its status (and `Retry-After`) decide whether the request is retried. */
export class HttpError extends Error {
  override name = "HttpError";
  constructor(
    readonly status: number,
    readonly headers: Readonly<Record<string, string>>,
    message: string
  ) {
    super(message);
  }
}

/** No response: a network error or a timeout. */
export class TransportError extends Error {
  override name = "TransportError";
  constructor(
    message: string,
    /** Whether the request may have reached the server. False when the connection never opened. */
    readonly sent: boolean
  ) {
    super(message);
  }
}

/** A 2xx response the step can't use. `retryable` says whether asking again could give a usable one. */
export class InvalidResponse extends Error {
  override name = "InvalidResponse";
  constructor(
    message: string,
    readonly retryable: boolean
  ) {
    super(message);
  }
}
