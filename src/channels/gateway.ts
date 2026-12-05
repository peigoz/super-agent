import type {ModelMessage} from 'ai';
import type {ChannelDefinition, IncomingMessage, OutgoingMessage} from './types';
import type {ToolRegistry} from '../tools/registry';
import {agentLoop} from '../agent/loop';

interface GatewayOptions {
  model: any;
  registry: ToolRegistry;
  buildSystem: () => string;
}

export class ChannelGateway {
  private channels = new Map<string, ChannelDefinition>();
  private sessions = new Map<string, ModelMessage[]>();
  private options: GatewayOptions;

  constructor(options: GatewayOptions) {
    this.options = options;
  }

  register(channel: ChannelDefinition): void {
    this.channels.set(channel.name, channel);

    channel.onMessage?.((msg: IncomingMessage) => {
      // 不 await：长连接要求 3 秒内 ack，agent 一轮可能跑几十秒
      void this.handleIncoming(channel.name, msg);
    });
  }

  async startAll(): Promise<void> {
    for (const [ name, ch ] of this.channels) {
      try {
        await ch.start();
        console.log(`  [gateway] ✓ ${name} 已启动`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`  [gateway] ✗ ${name} 启动失败: ${msg}`);
      }
    }
  }

  async stopAll(): Promise<void> {
    for (const [ , ch ] of this.channels) {
      await ch.stop();
    }
  }

  private async handleIncoming(channelName: string, msg: IncomingMessage): Promise<void> {
    const sessionKey = `${channelName}:${msg.senderId}`;
    console.log(`\n  [${channelName}] ${msg.senderName}: ${msg.text}`);

    if (!this.sessions.has(sessionKey)) {
      this.sessions.set(sessionKey, []);
    }
    const messages = this.sessions.get(sessionKey)!;

    const userMsg: ModelMessage = {role: 'user', content: msg.text};
    messages.push(userMsg);

    const system = this.options.buildSystem();
    const channel = this.channels.get(channelName);
    if (!channel) return;

    const target: OutgoingMessage = {
      channelId: msg.channelId,
      recipientId: msg.senderId,
      text: '',
      replyTo: msg.messageId,
    };

    // 通道支持流式 → 边跑边推；否则跑完再整体发送
    // 工具调用/结果进度也走 onTextDelta 追加，卡片内容连贯不割裂
    if (channel.stream) {
      try {
        await channel.stream(target, async (emit) => {
          await agentLoop({
            model: this.options.model,
            registry: this.options.registry,
            messages,
            system,
            onTextDelta: emit,
          });
        });
      } catch (err) {
        const m = err instanceof Error ? err.message : String(err);
        console.error(`  [${channelName}] ✗ 流式回复失败: ${m}`);
      }
      return;
    }

    await agentLoop({model: this.options.model, registry: this.options.registry, messages, system});

    const replyText = lastAssistantText(messages);
    if (replyText) {
      target.text = replyText;
      await channel.send(target);
      console.log(`  [${channelName}] → ${replyText.slice(0, 80)}${replyText.length > 80 ? '...' : ''}`);
    }
  }

  list(): Array<{name: string; description: string}> {
    return Array.from(this.channels.values()).map(ch => ({
      name: ch.name,
      description: ch.description,
    }));
  }
}

/** 取消息历史里最后一条 assistant 的文本内容 */
function lastAssistantText(messages: ModelMessage[]): string {
  const lastMsg = messages[ messages.length - 1 ];
  if (!lastMsg || lastMsg.role !== 'assistant') return '';

  const content = lastMsg.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((c: any) => c.type === 'text')
      .map((c: any) => c.text)
      .join('');
  }
  return '';
}
