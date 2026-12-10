import WebSocket from 'ws';
import { consola } from 'consola';
import { SFURoomManager } from './clientRooms';

interface WebSocketMessage {
  event: string;
  data: string;
}

export interface SFUPeerEvent {
  roomId: string;
  userId: string;
}

export interface SFUSyncRoom {
  room_id: string;
  user_ids: string[];
}

export interface SFUEventCallbacks {
  onPeerJoined?: (event: SFUPeerEvent) => void;
  onPeerLeft?: (event: SFUPeerEvent) => void;
  onSyncResponse?: (rooms: SFUSyncRoom[]) => void;
  onConnectionClosed?: () => void;
}

export class SFUClient {
  private ws: WebSocket | null = null;
  private serverId: string;
  private serverToken: string;
  private sfuHost: string;
  private reconnectAttempts = 0;
  private reconnectDelay = 10000;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private shouldReconnect = true;
  private healthInterval: NodeJS.Timeout | null = null;
  private syncInterval: NodeJS.Timeout | null = null;
  private connectionHealth = {
    lastPing: 0,
    isHealthy: true,
  };
  private roomManager: SFURoomManager;
  private callbacks: SFUEventCallbacks = {};
  /** Voice members this server speaks for; the SFU drops them with the connection, so they're added again on reconnect. */
  private virtualPeers = new Map<string, { roomId: string; listen: boolean }>();
  private onVirtualAudio: ((listener: string, speaker: string, datagram: Buffer) => void) | null = null;

  constructor(serverId: string, serverPassword: string, sfuHost: string) {
    this.serverId = serverId;
    this.serverToken = serverPassword;
    this.sfuHost = sfuHost;
    
    if (!serverId || !sfuHost) {
      throw new Error('SFU client requires serverId and sfuHost');
    }

    this.roomManager = new SFURoomManager(() => this.ws, serverId, serverPassword);
  }

  setCallbacks(cb: SFUEventCallbacks): void {
    this.callbacks = cb;
  }

  async connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      try {
        const wsUrl = this.buildWebSocketUrl();
        consola.info(`[SFU-Client:Step 1] Connecting to SFU server at ${wsUrl}`);
        
        this.ws = new WebSocket(wsUrl);
        this.shouldReconnect = true;

        const connectionTimeout = setTimeout(() => {
          if (this.ws && this.ws.readyState === WebSocket.CONNECTING) {
            consola.error(`[SFU-Client:Step 1] Connection timeout (10s) to ${wsUrl}`);
            this.ws.terminate();
            reject(new Error('SFU connection timeout'));
          }
        }, 10000);

        this.ws.on('open', () => {
          clearTimeout(connectionTimeout);
          consola.success(`[SFU-Client:Step 2] Connected to SFU server at ${wsUrl}`);
          this.reconnectAttempts = 0;
          this.connectionHealth.isHealthy = true;
          this.startHealthCheck();
          if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
          }
          
          this.roomManager.reregisterRooms()
            .then(() => {
              for (const [userId, p] of this.virtualPeers) this.sendVirtual("virtual_voice_join", p.roomId, userId, p.listen);
              if (this.roomManager.registeredRooms.size > 0) {
                this.roomManager.requestSync();
              }
            })
            .catch(error => {
              consola.error('[SFU-Client] Failed to re-register rooms after reconnection:', error);
            });
          
          resolve();
        });

        this.ws.on('message', (data: WebSocket.Data, isBinary: boolean) => {
          if (isBinary) {
            this.handleVirtualFrame(data as Buffer);
            return;
          }
          try {
            const message: WebSocketMessage = JSON.parse(data.toString());
            this.handleMessage(message);
          } catch (error) {
            consola.error('[SFU-Client] Error parsing SFU message:', error);
          }
        });

        this.ws.on('close', (code, reason) => {
          clearTimeout(connectionTimeout);
          consola.warn(`[SFU-Client] Connection closed: code=${code} reason="${reason}"`);
          this.ws = null;
          this.connectionHealth.isHealthy = false;
          this.roomManager.onConnectionClosed();
          if (this.shouldReconnect) this.callbacks.onConnectionClosed?.();
          this.scheduleReconnect();
        });

        // ws stops aborting the handshake itself the moment this event has a listener,
        // so tearing the socket down and deciding what happens next is ours from here.
        this.ws.on('unexpected-response', (_req, res) => {
          clearTimeout(connectionTimeout);
          res.resume();

          const refused = this.ws;
          this.ws = null;
          refused?.removeAllListeners();
          refused?.on('error', () => {});
          refused?.terminate();

          if (res.statusCode === 403 && this.adoptControlPort(res.headers['x-gryt-control-port'])) {
            this.connect().then(resolve, reject);
            return;
          }

          const error = new Error(`SFU refused the connection with HTTP ${res.statusCode}`);
          consola.error('[SFU-Client] Connection error:', error);
          this.connectionHealth.isHealthy = false;
          if (this.reconnectAttempts === 0) {
            reject(error);
          }
          this.scheduleReconnect();
        });

        this.ws.on('error', (error) => {
          clearTimeout(connectionTimeout);
          consola.error('[SFU-Client] Connection error:', error);
          this.connectionHealth.isHealthy = false;
          
          if (this.reconnectAttempts === 0) {
            reject(error);
          }
          this.scheduleReconnect();
        });

      } catch (error) {
        consola.error('[SFU-Client] Failed to create connection:', error);
        reject(error);
      }
    });
  }

  private buildWebSocketUrl(): string {
    let url = this.sfuHost;
    
    if (url.startsWith('https://')) {
      url = url.replace('https://', 'wss://');
    } else if (url.startsWith('http://')) {
      url = url.replace('http://', 'ws://');
    } else if (!url.startsWith('wss://') && !url.startsWith('ws://')) {
      url = `wss://${url}`;
    }
    
    if (!url.endsWith('/server')) {
      url = url.replace(/\/$/, '') + '/server';
    }
    
    return url;
  }

  // An SFU that has moved registration to its own port says so when it refuses one on
  // the published port. Follow it, so upgrading an SFU needs no change on this side.
  private adoptControlPort(hinted: string | string[] | undefined): boolean {
    const value = Array.isArray(hinted) ? hinted[0] : hinted;
    const port = Number(value);

    if (!value || !Number.isInteger(port) || port < 1 || port > 65535) {
      return false;
    }

    // Only the port moves. Keeping the host means this can never send registration,
    // and the server password with it, somewhere the operator did not already point us.
    const url = new URL(this.buildWebSocketUrl());
    if (url.port === String(port)) {
      return false;
    }

    const previous = url.port || 'the default port';
    url.port = String(port);
    this.sfuHost = url.toString();

    consola.warn(
      `[SFU-Client] This SFU takes registration on port ${port}, not ${previous}. ` +
      `Using ${this.sfuHost} instead. Set SFU_WS_HOST to that so it does not have to be ` +
      `worked out again on every boot.`
    );
    return true;
  }

  private stopHealthCheck(): void {
    if (this.healthInterval) {
      clearInterval(this.healthInterval);
      this.healthInterval = null;
    }
    if (this.syncInterval) {
      clearInterval(this.syncInterval);
      this.syncInterval = null;
    }
  }

  private startHealthCheck(): void {
    this.stopHealthCheck();
    this.connectionHealth.lastPing = Date.now();
    
    this.healthInterval = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        this.connectionHealth.isHealthy = false;
        this.stopHealthCheck();
        return;
      }

      this.connectionHealth.isHealthy = true;
      try {
        const msg: WebSocketMessage = {
          event: 'keep_alive',
          data: JSON.stringify({ timestamp: Date.now(), server_id: this.serverId }),
        };
        this.ws.send(JSON.stringify(msg));
      } catch {
        this.connectionHealth.isHealthy = false;
        this.stopHealthCheck();
      }
    }, 15000);

    // Two seconds, because a minute of disagreeing with the SFU is a bug report.
    // Cheap only while `onSyncResponse` fans out solely on an actual change.
    this.syncInterval = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN && this.roomManager.registeredRooms.size > 0) {
        this.roomManager.requestSync();
      }
    }, 2_000);
  }

  private scheduleReconnect(): void {
    if (!this.shouldReconnect) {
      consola.info('Reconnect disabled (manual shutdown). Skipping reconnect scheduling.');
      return;
    }

    if (this.reconnectTimer) return;

    this.reconnectAttempts++;
    const delay = this.reconnectDelay;
    consola.info(`Reconnecting to SFU in ${delay}ms (attempt ${this.reconnectAttempts})`);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch((error) => {
        consola.error('SFU reconnection failed:', error);
        this.scheduleReconnect();
      });
    }, delay);
  }

  private handleMessage(message: WebSocketMessage): void {
    this.connectionHealth.lastPing = Date.now();
    
    switch (message.event) {
      case 'room_joined':
        consola.success(`[SFU-Client] Room registration confirmed by SFU: ${message.data}`);
        break;
      case 'room_error':
        consola.error(`[SFU-Client] Room error from SFU: ${message.data}`);
        break;
      case 'peer_joined': {
        try {
          const data = JSON.parse(message.data) as { room_id: string; user_id: string };
          consola.info(`[SFU-Client] Peer joined: user=${data.user_id} room=${data.room_id}`);
          this.callbacks.onPeerJoined?.({ roomId: data.room_id, userId: data.user_id });
        } catch (e) {
          consola.error('[SFU-Client] Failed to parse peer_joined:', e);
        }
        break;
      }
      case 'peer_left': {
        try {
          const data = JSON.parse(message.data) as { room_id: string; user_id: string };
          consola.info(`[SFU-Client] Peer left: user=${data.user_id} room=${data.room_id}`);
          this.callbacks.onPeerLeft?.({ roomId: data.room_id, userId: data.user_id });
        } catch (e) {
          consola.error('[SFU-Client] Failed to parse peer_left:', e);
        }
        break;
      }
      case 'sync_response': {
        try {
          const data = JSON.parse(message.data) as { rooms: SFUSyncRoom[] };
          consola.info(`[SFU-Client] Sync response: ${data.rooms?.length ?? 0} rooms`);
          this.callbacks.onSyncResponse?.(data.rooms ?? []);
        } catch (e) {
          consola.error('[SFU-Client] Failed to parse sync_response:', e);
        }
        break;
      }
      case 'keep_alive':
        break;
      default:
        consola.debug(`[SFU-Client] Message: event=${message.event} data=${message.data}`);
    }
  }

  // ── Delegated room/user methods ───────────────────────────────────

  async registerRoom(roomId: string): Promise<void> {
    return this.roomManager.registerRoom(roomId);
  }

  async unregisterRoom(roomId: string): Promise<void> {
    return this.roomManager.unregisterRoom(roomId);
  }

  generateClientJoinToken(roomId: string, userId: string, capabilities: readonly string[]) {
    return this.roomManager.generateClientJoinToken(roomId, userId, capabilities);
  }

  async updateUserAudioState(roomId: string, userId: string, isMuted: boolean, isDeafened: boolean): Promise<void> {
    return this.roomManager.updateUserAudioState(roomId, userId, isMuted, isDeafened);
  }

  async setUserCapabilities(roomId: string, userId: string, capabilities: readonly string[]): Promise<void> {
    return this.roomManager.setUserCapabilities(roomId, userId, capabilities);
  }

  trackUserConnection(roomId: string, userId: string): boolean {
    return this.roomManager.trackUserConnection(roomId, userId);
  }

  untrackUserConnection(userId: string): void {
    this.roomManager.untrackUserConnection(userId);
  }

  getTrackedUser(userId: string): { roomId: string; userId: string; connectedAt: number } | undefined {
    return this.roomManager.getTrackedUser(userId);
  }

  getActiveUsers(): Map<string, { roomId: string; userId: string; connectedAt: number }> {
    return this.roomManager.getActiveUsers();
  }

  async disconnectUser(roomId: string, userId: string): Promise<void> {
    return this.roomManager.disconnectUser(roomId, userId);
  }

  /** Adds a voice member whose audio this server sends, such as someone in a Discord voice channel. */
  virtualVoiceJoin(roomId: string, userId: string, listen = false): void {
    this.virtualPeers.set(userId, { roomId, listen });
    this.sendVirtual("virtual_voice_join", roomId, userId, listen);
  }

  /** The room's audio for a member that joined with `listen`: which listener, whose voice by user id, then the datagram. */
  setVirtualAudioHandler(fn: ((listener: string, speaker: string, datagram: Buffer) => void) | null): void {
    this.onVirtualAudio = fn;
  }

  private handleVirtualFrame(b: Buffer): void {
    if (b.length < 2 || b[0] !== 2 || b.length < 3 + b[1]) return;
    const peer = b.subarray(2, 2 + b[1]).toString();
    const userLen = b[2 + b[1]];
    const at = 3 + b[1];
    if (!peer.startsWith("virtual:") || b.length < at + userLen) return;
    this.onVirtualAudio?.(peer.slice("virtual:".length), b.subarray(at, at + userLen).toString(), b.subarray(at + userLen));
  }

  virtualVoiceLeave(userId: string): void {
    const p = this.virtualPeers.get(userId);
    if (!p) return;
    this.virtualPeers.delete(userId);
    this.sendVirtual("virtual_voice_leave", p.roomId, userId);
  }

  /** One own-transport datagram from a virtual member: op 1, peer id length, peer id, datagram. */
  sendVirtualAudio(userId: string, datagram: Uint8Array): void {
    if (!this.virtualPeers.has(userId) || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const peer = Buffer.from(`virtual:${userId}`);
    if (peer.length > 255) return;
    this.ws.send(Buffer.concat([Buffer.from([1, peer.length]), peer, Buffer.from(datagram)]), { binary: true });
  }

  private sendVirtual(event: string, roomId: string, userId: string, listen = false): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ event, data: JSON.stringify({ room_id: roomId, user_id: userId, server_id: this.serverId, server_password: this.serverToken, listen }) }));
  }

  async setHiddenPeers(roomId: string, userId: string, hidden: string[]): Promise<void> {
    return this.roomManager.setHiddenPeers(roomId, userId, hidden);
  }

  requestSync(): void {
    this.roomManager.requestSync();
  }

  isConnected(): boolean {
    return this.ws !== null && 
           this.ws.readyState === WebSocket.OPEN && 
           this.connectionHealth.isHealthy;
  }

  getConnectionStatus(): {
    connected: boolean;
    healthy: boolean;
    registeredRooms: number;
    roomsToReregister: number;
    reconnectAttempts: number;
  } {
    return {
      connected: this.ws?.readyState === WebSocket.OPEN || false,
      healthy: this.connectionHealth.isHealthy,
      registeredRooms: this.roomManager.registeredRooms.size,
      roomsToReregister: this.roomManager.roomsToReregister.size,
      reconnectAttempts: this.reconnectAttempts,
    };
  }

  disconnect(): void {
    this.shouldReconnect = false;
    this.stopHealthCheck();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      consola.info('Disconnecting from SFU server');
      this.ws.close(1000, 'Server shutdown');
      this.ws = null;
    }
    this.roomManager.onDisconnect();
    this.connectionHealth.isHealthy = false;
  }
}
