/** JSON-RPC error codes (PLAN §11). Standard codes plus wv's -32001…-32007 range. */
export const RpcCode = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  NOT_FOUND: -32001,
  AMBIGUOUS: -32002,
  AUTH_REQUIRED: -32003,
  PROVIDER_ERROR: -32004,
  DEPENDENCY_MISSING: -32005,
  BUSY: -32006,
  UNSUPPORTED: -32007,
} as const;

export type RpcCodeValue = (typeof RpcCode)[keyof typeof RpcCode];

export interface RpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "RpcError";
  }

  toJSON(): RpcErrorObject {
    return this.data === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, data: this.data };
  }
}
