// Thunder Pro — protocol dispatcher (vscode-free).
import { TLRequest, protocolOf } from '../models';
import { sendRequest, SendOptions, SendResult } from '../sender';
import { sendWebSocketRequest } from './websocket';
import { sendSseRequest } from './sse';
import { sendGrpcRequest } from './grpc';

/** Route a request to its transport sender. HTTP (or unset) keeps the legacy path. */
export function dispatchRequest(req: TLRequest, opts: SendOptions): Promise<SendResult> {
  switch (protocolOf(req)) {
    case 'websocket':
      return sendWebSocketRequest(req, opts);
    case 'sse':
      return sendSseRequest(req, opts);
    case 'grpc':
      return sendGrpcRequest(req, opts);
    case 'http':
    default:
      return sendRequest(req, opts);
  }
}
