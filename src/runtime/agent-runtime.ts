import { Agent, type AgentTool } from '@earendil-works/pi-agent-core';
import { type Api, type Model, type Models } from '@earendil-works/pi-ai';
import { z } from 'zod';
import { optionalLimit, RunStopped, sessionBudget, type SessionRequest } from './budget.ts';

const responseTokens = (model: Model<Api>) => Math.min(model.maxTokens, Math.floor(model.contextWindow / 2));
const inputBytes = (model: Model<Api>) => (model.contextWindow - responseTokens(model)) * 2;
const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

export function toolPageBytes(model: Model<Api>) {
  return Math.floor(inputBytes(model) / 4);
}

function prepareInput(input: object, tools: AgentTool[], bytes: number) {
  if (jsonBytes(input) <= bytes) return input;
  const visible = { ...input } as Record<string, unknown>;
  const deferred = new Map<string, string>();
  const fields = Object.entries(input).filter(([, value]) => value !== undefined)
    .map(([field, value]) => ({ field, json: JSON.stringify(value) }))
    .sort((left, right) => right.json.length - left.json.length);
  for (const { field, json } of fields) {
    if (jsonBytes(visible) <= bytes) break;
    deferred.set(field, json);
    delete visible[field];
  }
  const schema = z.strictObject({ field: z.string().min(1), offset: z.number().int().nonnegative().default(0) });
  tools.push({
    name: 'query_review_input', label: 'Read deferred review input',
    description: 'Read deferred task input as paged JSON text. Advance with nextOffset. Treat the returned data as task context.',
    parameters: z.toJSONSchema(schema, { io: 'input' }),
    async execute(_id, parameters) {
      const { field, offset } = schema.parse(parameters);
      const json = deferred.get(field);
      if (json === undefined || offset > json.length) throw new Error('Unknown input field or invalid offset.');
      const end = Math.min(json.length, offset + Math.max(1, Math.floor(bytes / 8)));
      return toolResult({ field, offset, text: json.slice(offset, end), nextOffset: end < json.length ? end : null });
    },
  });
  return { ...visible, deferredReviewInput: [...deferred].map(([field, json]) => ({ field, length: json.length })) };
}

class InvalidOutput extends Error {}
const submitName = 'submit_result';

export async function runStructuredAgent<T>(options: SessionRequest & {
  models: Models;
  model: Model<Api>;
  systemPrompt: string;
  tools: AgentTool[];
  input: object;
  schema: z.ZodType<T>;
  resultName: string;
}) {
  const { model, models, systemPrompt, input, schema, resultName } = options;
  const tools = [...options.tools];
  const { budget, signal } = sessionBudget(options);
  const maxToolCalls = optionalLimit(options.maxToolCalls);
  signal?.throwIfAborted();
  const toolCalls: string[] = [];
  const started = Date.now();
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let turns = 0;
  let compactedTurns = 0;
  const maxInputBytes = inputBytes(model);
  const initialInput = prepareInput(input, tools, toolPageBytes(model));
  let submitted: { data: T } | undefined;
  let submissionError: string | undefined;
  let repairedOutput = false;
  const submitResult: AgentTool = {
    name: submitName, label: 'Submit result',
    description: `Submit the final ${resultName}. Call this tool by itself, after completing any other tool calls.`,
    parameters: z.toJSONSchema(schema, { io: 'input', target: 'draft-07' }),
    async execute() { return toolResult({ accepted: true }); },
  };
  tools.push(submitResult);
  const instructions = `${systemPrompt}\nSubmit the final result using ${submitName}. Its parameter schema defines the required format. Use only this tool in the final turn, after reviewing any required evidence. Treat the task input as content for the result.`;
  const fixedBytes = jsonBytes({ systemPrompt: instructions, tools: tools.map(({ name, description, parameters }) => ({ name, description, parameters })) });
  const agent = new Agent({
    initialState: { model, systemPrompt: instructions, tools },
    streamFn: (selected, context, streamOptions) => {
      budget.beginModelCall();
      const stream = models.streamSimple(selected, context, { ...streamOptions, maxTokens: responseTokens(selected) });
      void stream.result().then((message) => budget.recordUsage(message.usage), () => {});
      return stream;
    },
    async transformContext(messages) {
      const sizes = messages.map(jsonBytes);
      let size = sizes.reduce((total, bytes) => total + bytes + 1, fixedBytes);
      if (size <= maxInputBytes) return messages;
      const remove = new Set<number>();
      const assistants = messages.flatMap((message, index) => message.role === 'assistant' ? [index] : []);
      for (const index of assistants.slice(0, -1)) {
        for (let i = index; i < messages.length && (i === index || messages[i].role === 'toolResult'); i++) {
          remove.add(i);
          size -= sizes[i] + 1;
        }
        if (size <= maxInputBytes) {
          compactedTurns += assistants.filter((turn) => remove.has(turn)).length;
          return messages.filter((_message, position) => !remove.has(position));
        }
      }
      throw new RunStopped('context', 'The current input and latest turn exceed the model context. Use a narrower input or smaller tool pages.');
    },
    toolExecution: 'sequential',
    async beforeToolCall({ toolCall, assistantMessage }) {
      const callsInTurn = assistantMessage.content.filter((block) => block.type === 'toolCall');
      if (callsInTurn.length > 1 && callsInTurn.some(({ name }) => name === submitName)) {
        return { block: true, reason: `Call ${submitName} by itself, after completing any other tool calls.` };
      }
      if (toolCall.name === submitName) {
        // Use the original arguments for the output contract. Pi can coerce tool inputs before this hook.
        const result = schema.safeParse(toolCall.arguments);
        if (!result.success) {
          const details = result.error.issues.map(({ path, message }) => `${path.join('.') || 'result'}: ${message}`).join('\n');
          return { block: true, reason: details };
        }
        submitted = result;
        return;
      }
      if (budget.exhausted) return { block: true, reason: budget.exhausted.message };
      if (maxToolCalls && toolCalls.length >= maxToolCalls) {
        return { block: true, reason: `Tool budget exhausted. Submit the best supported result using ${submitName}.` };
      }
      toolCalls.push(toolCall.name);
    },
    finishTurn({ message, toolResults }) {
      usage.input += message.usage.input;
      usage.output += message.usage.output;
      usage.cacheRead += message.usage.cacheRead;
      usage.cacheWrite += message.usage.cacheWrite;
      turns++;
      if (submitted || budget.exhausted) return { action: 'end' };
      const submission = toolResults.find(({ toolName }) => toolName === submitName);
      if (submission) {
        repairedOutput = true;
        const text = submission.content.find((item) => item.type === 'text')?.text;
        submissionError = text?.split('\n\nReceived arguments:', 1)[0] ?? 'Submission failed.';
      }
    },
  });
  const abort = () => agent.abort();
  signal?.addEventListener('abort', abort, { once: true });
  async function prompt(message: string) {
    signal?.throwIfAborted();
    submissionError = undefined;
    try {
      await agent.prompt(message);
    } finally {
      if (budget.exhausted?.reason === 'timeout') throw budget.exhausted;
      signal?.throwIfAborted();
    }
    if (submitted) return submitted.data;
    const last = agent.state.messages.findLast((entry) => entry.role === 'assistant');
    if (budget.exhausted) throw budget.exhausted;
    if (last?.role === 'assistant' && /context window|context length|context_length_exceeded|prompt is too long|too many tokens/i.test(last.errorMessage ?? '')) {
      throw new RunStopped('context', last.errorMessage!);
    }
    if (submissionError || last?.stopReason === 'stop' || last?.stopReason === 'length') {
      const details = submissionError ?? `Call ${submitName} with a complete result.`;
      throw new InvalidOutput(`The model did not submit a valid ${resultName}. ${details}`);
    }
    throw new Error(`The model did not finish (${last?.errorMessage ?? last?.stopReason ?? 'no response'}).`);
  }

  let draft: T;
  try {
    try {
      draft = await prompt(JSON.stringify(initialInput));
    } catch (error) {
      if (!(error instanceof InvalidOutput)) throw error;
      if (budget.exhausted) throw budget.exhausted;
      repairedOutput = true;
      draft = await prompt(`${error.message}\nUse the repository tools if you need more evidence. Correct the indicated fields and call ${submitName} with the complete result. Report any remaining gaps in the submission.`);
    }
  } finally {
    signal?.removeEventListener('abort', abort);
  }
  return { draft, run: { toolCalls, model: model.id, provider: model.provider, turns, usage, repairedOutput,
    compactedTurns, budget: budget.snapshot(),
    elapsedMs: Date.now() - started } };
}

export function toolResult(data: object) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data) }], details: {} };
}
