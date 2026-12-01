declare module "ws" {
  import type { Server } from "node:http";

  export class WebSocketServer {
    constructor(options: { server: Server });
    readonly clients: Set<WebSocket>;
    on(event: "connection", handler: (socket: WebSocket) => void): void;
    close(): void;
  }

  export interface WebSocket {
    on(event: "message", handler: (data: Buffer | string) => void): void;
    send(data: string): void;
    terminate(): void;
  }
}
