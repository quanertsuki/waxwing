// Shared operation error type. Adapters classify failures by this stable code
// and HTTP status instead of parsing message text.
export class OperationError extends Error {
  constructor(message, {code = 'INVALID_ARGUMENT', status = 400} = {}) {
    super(message);
    this.name = 'OperationError';
    this.code = code;
    this.status = status;
  }
}

export function conflictError(message, code = 'CONFLICT') {
  return new OperationError(message, {code, status: 409});
}

export function notFoundError(message, code = 'NOT_FOUND') {
  return new OperationError(message, {code, status: 404});
}
