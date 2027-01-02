import { withDurableExecution, DurableContext } from '@aws/durable-execution-sdk-js';

export const handler = withDurableExecution(async (event: any, context: DurableContext) => {
  const scanId = await context.step('generate-scan-id', async () => 'id');

  try {
    await context.step('publish-started', async () => publish('started'));

    const [transcript, moderation] = await context.parallel([
      // Branch 1: audio to text
      async (childContext) => {
        const transcriptionResult = await childContext.waitForCallback<string>(
          'transcription-result',
          async (callbackToken: string) => {
            const jobNames = ['a', 'b'].map((suffix) => `transcribe-${suffix}`);
            await startTranscription(callbackToken + jobNames.join());
          },
        );
        const parsed = await childContext.step('parse-transcript', async () => parse(transcriptionResult));
        await childContext.step<string>('store-transcript', async () => store(parsed));
        return parsed;
      },
      // Branch 2: moderation
      async (childContext) => {
        try {
          await childContext.step('publish-toxicity-started', async () => publish('started'));
          const toxicity = await childContext.step('detect-toxicity', async () => detect().split(',').map((label) => label.trim()).join());
          await childContext.step('publish-toxicity-finished', async () => publish(toxicity));
          return toxicity;
        } catch (error) {
          await childContext.step('record-moderation-error', async () => publish('failed'));
          throw error;
        }
      },
      // Branch 3: a single step
      async (childContext) => {
        return await childContext.step('summarize', async () => summarize());
      },
    ]);

    await context.step('combine', async () => combine(transcript, moderation));
  } catch (error) {
    await context.step('publish-failed', async () => publish('failed'));
    throw error;
  }
});

declare function startTranscription(token: string): Promise<void>;
declare function parse(text: string): string;
declare function store(text: string): string;
declare function publish(text: string): void;
declare function detect(): string;
declare function summarize(): string;
declare function combine(a: unknown, b: unknown): string;
