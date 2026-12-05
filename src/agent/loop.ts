import {type ModelMessage, streamText} from "ai";
import {detect, recordCall, recordResult, resetHistory} from '../agent/loop-detection';
import {isRetryable, calculateDelay, sleep} from './retry';
import type {ToolRegistry} from "../tools/registry";
import {type UsageTracker, normalizeUsage} from '../usage/tracker';
import type {LocalTraceRecorder} from "../trace/recorder";


const MAX_STEPS = 10;
const MAX_RETRIES = 3;

const TOKEN_BUDGET = 200_000;

/** 工具参数/结果作为进度行的截断长度（write 之类的大参数不宜全量输出） */
const TOOL_DETAIL_LIMIT = 200;

/** 工具事件格式化成一行进度文本，追加进 onTextDelta 流，保证卡片连贯 */
function toolEventLine(event: {phase: 'call' | 'result'; name: string; input?: unknown; output?: unknown}): string {
  const payload = JSON.stringify(event.phase === 'call' ? event.input : event.output) ?? '';
  const detail = payload.length > TOOL_DETAIL_LIMIT ? `\n ${payload.slice(0, TOOL_DETAIL_LIMIT)}…` : payload;
  return `\n🔧 [${event.phase === 'call' ? '调用' : '结果'}: \`${event.name}\`]  ${detail}\n`;
}

export interface BudgetState {
  used: number;
  limit: number;
}

export interface AgentLoopOptions {
  model: any,
  registry: ToolRegistry,
  messages: ModelMessage[],
  system: string,
  tracker?: UsageTracker,
  signal?: AbortSignal,
  trace?: LocalTraceRecorder,
  /** 每段回答文本产出时回调一次，供 Channel 做流式输出（含工具调用/结果进度，保证卡片连贯） */
  onTextDelta?: (delta: string) => void | Promise<void>,
}
export async function agentLoop({
  model,
  registry,
  messages,
  system,
  tracker,
  signal,
  trace,
  onTextDelta,
}: AgentLoopOptions) {
  let step = 0;
  resetHistory();

  while (step < MAX_STEPS) {
    step++;
    console.log(`\n--- Step ${step} ---`);
    trace?.recordStepStarted({step, system, messages});

    let hasToolCall = false;
    let shouldBreak = false;
    let lastToolCall: {name: string; input: unknown} | null = null;
    let stepResponse: Awaited<ReturnType<typeof streamText>[ 'finalStep' ]>[ 'response' ];
    let stepUsage: Awaited<ReturnType<typeof streamText>[ 'usage' ]>;
    let fullText = '';

    // 步骤级重试：包裹整个 stream 消费过程
    for (let attempt = 1; ; attempt++) {
      try {
        const result = streamText({model, system, tools: registry.toAISDKFormat(), messages, maxRetries: 0, onError: () => { }, abortSignal: signal, });

        for await (const part of result.stream) {
          switch (part.type) {
            case 'text-delta':
              process.stdout.write(part.text);
              fullText += part.text;
              await onTextDelta?.(part.text);
              break;

            case 'tool-call':
              hasToolCall = true;
              lastToolCall = {name: part.toolName, input: part.input};
              console.log(`  [调用: ${part.toolName}(${JSON.stringify(part.input)})]`);
              await onTextDelta?.(toolEventLine({phase: 'call', name: part.toolName, input: part.input}));

              const detection = detect(part.toolName, part.input);
              if (detection.stuck) {
                console.log(`  ${detection.message}`);
                if (detection.level === 'critical') {
                  shouldBreak = true;
                } else {
                  messages.push({
                    role: 'user' as const,
                    content: `[系统提醒] ${detection.message}。请换一个思路解决问题，不要重复同样的操作。`,
                  });
                }
              }
              recordCall(part.toolName, part.input);
              break;

            case 'tool-result':
              console.log(`  [结果: ${JSON.stringify(part.output)}]`);
              if (lastToolCall) {
                recordResult(lastToolCall.name, lastToolCall.input, part.output);
              }
              await onTextDelta?.(toolEventLine({phase: 'result', name: part.toolName, output: part.output}));
              break;
          }
        }

        const finalStep = await result.finalStep;
        stepResponse = finalStep.response;
        stepUsage = finalStep.usage;
        break; // 成功完成，跳出重试循环
      } catch (error) {
        trace?.recordAttemptError(step, attempt, error);
        if (attempt > MAX_RETRIES || !isRetryable(error as Error)) throw error;
        const delay = calculateDelay(attempt);
        console.log(`  [重试] 第 ${attempt}/${MAX_RETRIES} 次失败，${delay}ms 后重试...`);
        await sleep(delay);
        hasToolCall = false;
        fullText = '';
        shouldBreak = false;
        lastToolCall = null;
      }
    }

    if (shouldBreak) {
      console.log('\n[循环检测触发，Agent 已停止]');
      break;
    }

    // 拿到这一步的完整结果，追加到消息历史
    messages.push(...stepResponse.messages);

    // Token 预算追踪：budget 由调用方持有，跨轮持续累计
    const inp = stepUsage.inputTokens ?? 0;
    const out = stepUsage.outputTokens ?? 0;

    const norm = normalizeUsage(stepUsage);
    const stepRecord = tracker?.record(model?.modelId || 'mock-model', norm);
    trace?.recordStepCompleted({
      step,
      text: fullText,
      outputMessages: stepResponse.messages,
      usage: norm,
    });

    // cache 命中时才打印一行简洁状态，让 cache hit 立刻可见
    if (stepRecord && (norm.cacheReadTokens > 0 || norm.cacheWriteTokens > 0)) {
      const tag = norm.cacheReadTokens > 0 ? `\x1b[38;5;36m✓ cache hit\x1b[0m` : `\x1b[38;5;220m✎ cache write\x1b[0m`;
      const detail = norm.cacheReadTokens > 0 ? `read ${norm.cacheReadTokens}` : `write ${norm.cacheWriteTokens}`;
      console.log(`  [${tag}] ${detail} tokens · 本步 $${stepRecord.cost.toFixed(5)}`);
    }

    const totalTokens = stepUsage.totalTokens ? stepUsage.totalTokens : (inp + out);
    const pct = Math.round(totalTokens / TOKEN_BUDGET * 100);
    console.log(`  [Token] ${totalTokens}/${TOKEN_BUDGET} (${pct}%)`);

    if (totalTokens > TOKEN_BUDGET) {
      console.log('\n[Token 预算耗尽]');
      break;
    }

    // 退出条件：模型没有调用任何工具，说明它认为可以直接回复了
    if (!hasToolCall) {
      if (fullText) console.log();
      break;
    }

    // 还有工具调用 → 继续循环，让模型看到工具结果后继续思考
    console.log('  → 模型还在工作，继续下一步...');
  }

  if (step >= MAX_STEPS) {
    console.log('\n[达到最大步数限制，强制停止]');
  }
}