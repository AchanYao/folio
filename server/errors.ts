export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public hint?: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export function badRequest(code: string, message: string, hint?: string): HttpError {
  return new HttpError(400, code, message, hint);
}
