export type WorkerFn<T, R = void> = (data: T) => Promise<R> | R;

interface Task<T, R> {
  data: T;
  resolve: (value: R) => void;
  reject: (err: unknown) => void;
}

/**
 * A concurrency-limited async queue.
 */
export default class Queue<T, R = void> {
  private _worker: WorkerFn<T, R>;
  private _concurrency: number;
  private _workers = 0;
  private _head = 0;
  private _tasks: Array<Task<T, R> | undefined> = [];
  private _drainWaiters: Array<() => void> = [];

  constructor(worker: WorkerFn<T, R>, concurrency: number) {
    this._worker = worker;
    this._concurrency = concurrency;
  }

  get concurrency(): number {
    return this._concurrency;
  }

  set concurrency(c: number) {
    this._concurrency = c;
    this._processNext();
  }

  push(data: T): Promise<R> {
    return new Promise<R>((resolve, reject) => {
      this._tasks.push({ data, resolve, reject });
      this._processNext();
    });
  }

  drain(): Promise<void> {
    if (this.length() === 0 && this._workers === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this._drainWaiters.push(resolve);
    });
  }

  length(): number {
    return this._tasks.length - this._head;
  }

  running(): number {
    return this._workers;
  }

  private _processNext(): void {
    while (
      this._workers < this._concurrency &&
      this._head < this._tasks.length
    ) {
      const task = this._tasks[this._head] as Task<T, R>;
      this._tasks[this._head++] = undefined;
      if (this._head * 2 >= this._tasks.length) {
        this._tasks = this._tasks.slice(this._head);
        this._head = 0;
      }
      this._workers++;
      Promise.resolve()
        .then(() => this._worker(task.data))
        .then(task.resolve, task.reject)
        .finally(() => {
          this._workers--;
          if (this._head < this._tasks.length) {
            this._processNext();
          } else if (this._workers === 0) {
            const waiters = this._drainWaiters;
            this._drainWaiters = [];
            for (const resolve of waiters) resolve();
          }
        });
    }
  }
}
