import type {LarkChannel, NormalizedMessage} from '@larksuiteoapi/node-sdk';
import type {ChannelDefinition, IncomingMessage, OutgoingMessage} from './types';
import {startDashboard} from './dashboard';

interface FeishuConfig {
  appId: string;
  appSecret: string;
  port: number;
}

/**
 * 基于官方 Channel SDK（createLarkChannel）的飞书通道。
 * 相比裸 WSClient：消息归一化、去重/防重推、群聊策略、markdown 分块、
 * 以及 cardkit 卡片流式更新都由 SDK 负责。
 */
export class FeishuChannel implements ChannelDefinition {
  name = 'feishu';
  description = '飞书 Bot 消息通道（Channel SDK 长连接 + 流式回复）';

  private config: FeishuConfig;
  private messageHandler?: (msg: IncomingMessage) => void;
  private channel?: LarkChannel;
  private httpServer?: any;

  constructor(config: FeishuConfig) {
    this.config = config;
  }

  onMessage(handler: (msg: IncomingMessage) => void): void {
    this.messageHandler = handler;
  }

  async start(): Promise<void> {
    // 启动状态面板（不管有没有配飞书都起）
    this.httpServer = await startDashboard({
      port: this.config.port,
      feishuConnected: !!this.config.appId,
      onTestMessage: (msg) => this.messageHandler?.(msg),
    });

    if (!this.config.appId || !this.config.appSecret) {
      console.log('    飞书未配置 APP_ID / APP_SECRET，仅启动 Dashboard');
      console.log('    用页面上的「发送测试消息」或 curl 测试 Channel 流程');
      return;
    }

    // 动态 import：没配飞书时不加载这个笨重的 SDK
    const lark = await import('@larksuiteoapi/node-sdk');

    const channel = lark.createLarkChannel({
      appId: this.config.appId,
      appSecret: this.config.appSecret,
      loggerLevel: lark.LoggerLevel.warn,
      // SDK 默认群聊必须 @ 机器人才响应，这里保持跟旧实现一致：都响应
      policy: {requireMention: false},
      outbound: {streamInitialText: '🤔 正在处理…'},
    });

    channel.on('message', (msg: NormalizedMessage) => {
      this.messageHandler?.({
        channelId: msg.chatId,
        senderId: msg.senderId,
        senderName: msg.senderName || msg.senderId,
        text: msg.content,
        messageId: msg.messageId,
        raw: msg,
      });
    });

    channel.on('error', (err) => {
      console.error(`    [feishu] ${err.code}: ${err.message}`);
    });

    await channel.connect();
    this.channel = channel;
    console.log('    飞书长连接已建立（Channel SDK，无需 ngrok）');
  }

  async stop(): Promise<void> {
    await this.channel?.disconnect();
    this.httpServer?.close();
  }

  async send(message: OutgoingMessage): Promise<void> {
    if (!this.channel) {
      console.log(`    [feishu] 未配置飞书，跳过发送: ${message.text.slice(0, 50)}`);
      return;
    }

    try {
      await this.channel.send(message.channelId, {markdown: message.text}, {replyTo: message.replyTo});
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`    [feishu] 发送失败: ${msg}`);
    }
  }

  async stream(
    target: OutgoingMessage,
    producer: (emit: (delta: string) => Promise<void>) => Promise<void>,
  ): Promise<void> {
    if (!this.channel) {
      console.log('    [feishu] 未配置飞书，跳过流式回复，仅终端输出');
      await producer(async () => { });
      return;
    }

    // 卡片流式：SDK 内部按 100ms/50 字符节流、串行化、超 30k 自动换卡
    // ponytail: 步骤级重试时已流出的片段回不去，重试文本会追加在后（低频，仅可重试错误）。
    // 要彻底解决需把 append 换成分片级 setContent 语义。
    await this.channel.stream(
      target.channelId,
      {markdown: (ctl) => producer((delta) => ctl.append(delta))},
      {replyTo: target.replyTo},
    );
  }
}
