export interface IncomingMessage {
  channelId: string;
  senderId: string;
  senderName: string;
  text: string;
  /** 原始消息 ID，用于回复时挂线程 */
  messageId?: string;
  raw?: unknown;
}

export interface OutgoingMessage {
  channelId: string;
  recipientId: string;
  text: string;
  /** 传了就作为对这条消息的回复发送 */
  replyTo?: string;
}

export interface ChannelDefinition {
  name: string;
  description: string;

  start(): Promise<void> | void;
  stop(): Promise<void> | void;
  send(message: OutgoingMessage): Promise<void>;

  /**
   * 支持流式回复的通道实现此方法，Gateway 会优先走这里；
   * 未实现的通道回退到「跑完 agent 再 send()」。
   */
  stream?(
    target: OutgoingMessage,
    producer: (emit: (delta: string) => Promise<void>) => Promise<void>,
  ): Promise<void>;

  onMessage?: (handler: (msg: IncomingMessage) => void) => void;
}
