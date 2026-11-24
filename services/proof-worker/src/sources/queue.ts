/**
 * A single-consumer async queue: producers push, the consumer reads it with `for await`. Queued
 * items are always handed out before an end or a failure is reported. `onReturn` runs when the
 * consumer stops early (break, throw).
 */
export class AsyncQueue<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private ended = false;
  private failure: unknown = null;
  private wake: (() => void) | null = null;
  private iterated = false;

  constructor(private readonly onReturn?: () => void | Promise<void>) {}

  push(v: T) {
    if (this.ended) return;
    this.items.push(v);
    this.notify();
  }

  end() {
    this.ended = true;
    this.notify();
  }

  fail(err: unknown) {
    if (this.failure === null) this.failure = err ?? new Error("source failed");
    this.ended = true;
    this.notify();
  }

  private notify() {
    const w = this.wake;
    this.wake = null;
    w?.();
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    if (this.iterated) throw new Error("this frame stream can only be read once");
    this.iterated = true;
    return {
      next: async (): Promise<IteratorResult<T>> => {
        for (;;) {
          if (this.items.length) return { value: this.items.shift()!, done: false };
          if (this.failure !== null) throw this.failure;
          if (this.ended) return { value: undefined, done: true };
          await new Promise<void>((r) => (this.wake = r));
        }
      },
      return: async (): Promise<IteratorResult<T>> => {
        this.ended = true;
        this.items = [];
        await this.onReturn?.();
        return { value: undefined, done: true };
      },
    };
  }
}
