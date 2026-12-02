export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public hint?: string,
    public englishMessage?: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

/** Its message comes from another system, not from Folio's interface copy. */
export class ExternalHttpError extends HttpError {}

export function badRequest(code: string, message: string, hint?: string): HttpError {
  return new HttpError(400, code, message, hint);
}
