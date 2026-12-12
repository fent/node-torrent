import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough, type Readable, Stream } from 'node:stream';
import StreamSpeed from 'streamspeed';

import {
  type FileEntry,
  type HasherInput,
  isReadableStream,
  isStreamEntry,
  isStreamInput,
  type ResolvedItem,
  resolveInputs,
  type StreamEntry,
  sortByPath,
} from './inputs';
import Queue from './queue';
import { isValidPathSegment } from './schema';
import * as util from './util';

export {
  type FileEntry,
  type HasherInput,
  isReadableStream,
  isStreamEntry,
  type StreamEntry,
};

/**
 * defaults
 */
const PIECE_LENGTH = 262144; // 256kb
const MAX_FILES_OPENED = 250;
const SMALL_FILE_THRESHOLD = 64 * 1024; // 64kb

/**
 * Hashes a buffer synchronously.
 */
const sha1 = (buffer: Buffer): Buffer => {
  return crypto.createHash('sha1').update(buffer).digest();
};

/**
 * Hashes a buffer asynchronously on the native crypto threadpool.
 */
const sha1Async = async (buffer: Buffer): Promise<Buffer> => {
  return Buffer.from(await crypto.subtle.digest('SHA-1', buffer));
};

/**
 * Rounds a number to given decimal place.
 */
const round = (num: number, dec: number): number => {
  const pow = 10 ** dec;
  return Math.round(num * pow) / pow;
};

export interface FileTask extends FileEntry {
  piece: number;
  offset: number;
  stream?: Readable;
  filepath?: string;
}

export interface PieceBuffer {
  buffer: Buffer | null;
  length: number;
  bytesWritten: number;
}

interface WalkNode {
  relPath: string;
  fullPath: string;
  done: boolean;
  isDir?: boolean;
  trusted?: boolean;
  entry?: FileEntry;
  children?: WalkNode[];
}

export interface HasherOptions {
  maxFiles?: number;
  stopOnErr?: boolean;
}

/**
 * Builds a torrent's file list and hashes it into pieces.
 *
 * Inputs are first resolved and validated, then piece offsets are planned. When
 * every input length is known, files are read in parallel. If any stream length
 * is unknown, any 2+ known-length prefix items are hashed in parallel before
 * switching to a sequential pass for the remaining items.
 */
export default class Hasher<T = void> extends Stream implements PromiseLike<T> {
  public pieceLength: number;
  public maxFiles: number;
  public stopOnErr: boolean;
  public dir: string;
  public files: FileEntry[];
  public pieces: number;
  public ready: boolean;
  public hashing: boolean;
  public paused: boolean;
  public stopped: boolean;
  public readable: boolean;
  public err?: Error;
  public filetasks: FileTask[];
  public totalSize: number;
  public lastPieceLength: number;
  public streamGroup: StreamSpeed;
  public unknownLengths: boolean;
  public excludePath?: string;
  private _baseDir: string;
  private _smallFileMeter: PassThrough = new PassThrough();
  private _pendingHashes: Array<Promise<void>> = [];
  private _promise: Promise<T> | null = null;
  private _settled: { ok: true; value: T } | { ok: false; err: Error } | null =
    null;
  private _resolve?: (value: T) => void;
  private _reject?: (err: Error) => void;

  /**
   * Resolves the inputs and prepares the hasher.
   */
  constructor(
    dir: string,
    list: HasherInput[],
    pieceLength?: number | null,
    options?: HasherOptions,
  ) {
    super();
    options = options || {};

    // Set defaults.
    this.pieceLength = pieceLength || PIECE_LENGTH;
    this.maxFiles = options.maxFiles || MAX_FILES_OPENED;
    this.stopOnErr = options.stopOnErr || false;

    // Init arrays that will be used every time during hashing.
    this.dir = dir;
    this._baseDir = path.resolve(dir);
    this.files = [];
    this.pieces = 0;
    this.ready = false;
    this.hashing = false;
    this.paused = false;
    this.stopped = false;
    this.unknownLengths = false;
    this.readable = false;
    this.filetasks = [];
    this.totalSize = 0;
    this.lastPieceLength = 0;
    this.streamGroup = new StreamSpeed();

    if (this.stopOnErr) {
      this.once('error', (err: Error) => {
        this.err = err;
      });
    }

    if (list.some(isStreamInput)) {
      resolveInputs(this.dir, list, this.maxFiles, (file, found, pending) => {
        this.emit('stat', file, found, pending);
      }).then(
        (items) => this._beginHashing(items),
        (err: Error) => this._emitError(err),
      );
      return;
    }

    this._beginPathInputs(list);
  }

  // ---------------------------------------------------------------------------
  // Setup
  // ---------------------------------------------------------------------------

  private _initStreamGroup(): void {
    this.streamGroup = new StreamSpeed();
    this._smallFileMeter = new PassThrough();
    this.streamGroup.add(this._smallFileMeter);
  }

  private _emitEnd(): void {
    this.emit('end');
    this._resolveResult(undefined as T);
  }

  /** @internal */
  _resolveResult(value: T): void {
    if (this._settled) return;
    this._settled = { ok: true, value };
    this._resolve?.(value);
  }

  /** @internal */
  _rejectResult(err: Error): void {
    if (this._settled) return;
    this._settled = { ok: false, err };
    this._reject?.(err);
  }

  private _getPromise(): Promise<T> {
    if (!this._promise) {
      this._promise = new Promise<T>((resolve, reject) => {
        if (this._settled) {
          if (this._settled.ok) resolve(this._settled.value);
          else reject(this._settled.err);
          return;
        }
        this._resolve = resolve;
        this._reject = reject;
        this.once('error', (err: Error) => {
          this._rejectResult(err);
        });
      });
    }
    return this._promise;
  }

  // biome-ignore lint/suspicious/noThenProperty: Hasher intentionally implements PromiseLike<T>
  then<TResult1 = T, TResult2 = never>(
    onfulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return this._getPromise().then(onfulfilled, onrejected);
  }

  catch<TResult = never>(
    onrejected?: ((reason: unknown) => TResult | PromiseLike<TResult>) | null,
  ): Promise<T | TResult> {
    return this._getPromise().catch(onrejected);
  }

  finally(onfinally?: (() => void) | null): Promise<T> {
    return this._getPromise().finally(onfinally);
  }

  /**
   * Reports an error on the next tick so callers can attach listeners.
   */
  private _emitError(err: Error): void {
    process.nextTick(() => this.emit('error', err));
  }

  /**
   * Starts reading pure path inputs. Paths are sorted so the resulting torrent
   * does not depend on filesystem iteration order.
   */
  private async _beginPathInputs(list: HasherInput[]): Promise<void> {
    try {
      await fs.promises.access(this.dir);
    } catch (err) {
      this.emit('error', err);
      return;
    }

    if (typeof list[0] === 'string') {
      await this._loadPaths(list as string[]);
    } else {
      this._useFileEntries(list as FileEntry[]);
    }
  }

  /**
   * Stats and expands paths in sorted DFS order, overlapping file hashing with
   * discovery as soon as the leading sorted prefix finishes statting.
   */
  private async _loadPaths(paths: string[]): Promise<void> {
    this.hashing = true;
    this.stopped = false;
    this.filetasks = [];
    this.totalSize = 0;
    this.pieces = 0;
    this.lastPieceLength = 0;
    this._initStreamGroup();

    const pieces: Array<PieceBuffer | null> = [];
    let piece = 0;
    let offset = 0;
    let totalRead = 0;
    let knownTotalSize = 0;
    let lastPercent = 0;
    let speed = 0;
    let avg = 0;
    let foundFiles = 0;

    this.streamGroup.on('speed', (s: number, a: number) => {
      speed = s;
      avg = a;
    });

    const emitProgress = () => {
      const percent = round((totalRead / knownTotalSize) * 100, 2);
      if (lastPercent !== percent) {
        this.emit('progress', percent, speed, avg);
        lastPercent = percent;
      }
    };

    const onBytes = (bytes: number) => {
      totalRead += bytes;
      emitProgress();
    };

    const filesqueue = new Queue<FileTask>(
      (task) => this._hashParallelTask(task, pieces, onBytes),
      this.maxFiles,
    );

    const enqueueFile = (entry: FileEntry, filepath?: string) => {
      this.files.push(entry);
      const task: FileTask = {
        length: entry.length,
        path: entry.path,
        piece,
        offset,
        filepath,
      };
      this.filetasks.push(task);

      this.totalSize += entry.length;
      piece = Math.floor(this.totalSize / this.pieceLength);
      offset = this.totalSize - this.pieceLength * piece;

      const pieceCount = Math.ceil(this.totalSize / this.pieceLength);
      while (pieces.length < pieceCount) {
        pieces.push({
          buffer: null,
          length: this.pieceLength,
          bytesWritten: 0,
        });
      }
      this.pieces = pieceCount;
      this.lastPieceLength =
        pieceCount === 0
          ? 0
          : this.totalSize - this.pieceLength * (pieceCount - 1);

      void filesqueue.push(task);
    };

    const sortedPaths = Array.from(paths).sort((a, b) =>
      sortByPath(
        { path: util.splitPath(a), length: 0 },
        { path: util.splitPath(b), length: 0 },
      ),
    );
    const rootNodes: WalkNode[] = sortedPaths.map((relPath) => {
      const fullPath = path.resolve(this._baseDir, relPath);
      const relative = path.relative(this._baseDir, fullPath);
      const safe =
        !relative.startsWith('..') &&
        !path.isAbsolute(relative) &&
        (relPath === '.' ||
          util
            .splitPath(relPath)
            .every((seg) => isValidPathSegment(Buffer.from(seg))));
      return {
        relPath,
        fullPath,
        done: false,
        trusted: safe,
      };
    });
    const stack: Array<{ nodes: WalkNode[]; index: number }> = [
      { nodes: rootNodes, index: 0 },
    ];

    const flushReadyPrefix = () => {
      while (stack.length > 0) {
        const top = stack[stack.length - 1];
        if (top.index >= top.nodes.length) {
          stack.pop();
          continue;
        }
        const node = top.nodes[top.index];
        if (!node.done) break;
        top.index++;
        if (node.children) {
          stack.push({ nodes: node.children, index: 0 });
        } else if (node.entry) {
          enqueueFile(node.entry, node.trusted ? node.fullPath : undefined);
        }
      }
    };

    // Walk in parallel LIFO (DFS) order so the earliest sorted files finish
    // statting first and enter the hashing queue immediately.
    const statStack: WalkNode[] = Array.from(rootNodes).reverse();
    let runningStats = 0;

    const expandDir = async (node: WalkNode): Promise<void> => {
      this.emit(
        'stat',
        node.fullPath,
        foundFiles,
        statStack.length + runningStats - 1,
      );
      const entries = await fs.promises.readdir(node.fullPath, {
        withFileTypes: true,
      });
      entries.sort((a, b) => Number(a.name > b.name) - Number(a.name < b.name));
      node.children = entries
        .map((dirent) => {
          const relPath = path.join(node.relPath, dirent.name);
          return {
            relPath,
            fullPath: path.join(node.fullPath, dirent.name),
            done: false,
            isDir: dirent.isDirectory(),
            trusted: node.trusted,
          };
        })
        .filter((child) => child.fullPath !== this.excludePath);
      node.done = true;
      for (let i = node.children.length - 1; i >= 0; i--) {
        statStack.push(node.children[i]);
      }
      flushReadyPrefix();
    };

    const processNode = async (node: WalkNode): Promise<void> => {
      if (node.isDir) {
        await expandDir(node);
        return;
      }

      const stat = await fs.promises.stat(node.fullPath);
      if (this.err || this.stopped) return;

      if (stat.isDirectory()) {
        await expandDir(node);
      } else if (stat.isFile()) {
        foundFiles++;
        knownTotalSize += stat.size;
        if (totalRead > 0) emitProgress();
        node.entry = {
          length: stat.size,
          path: util.splitPath(node.relPath),
        };
        node.done = true;
        this.emit(
          'stat',
          node.fullPath,
          foundFiles,
          statStack.length + runningStats - 1,
        );
        flushReadyPrefix();
      } else {
        node.done = true;
        this.emit(
          'stat',
          node.fullPath,
          foundFiles,
          statStack.length + runningStats - 1,
        );
        flushReadyPrefix();
      }
    };

    let err: unknown = null;
    await new Promise<void>((resolve) => {
      const pump = () => {
        if (err || this.err || this.stopped) {
          if (runningStats === 0) resolve();
          return;
        }
        while (runningStats < this.maxFiles && statStack.length > 0) {
          const node = statStack.pop() as WalkNode;
          runningStats++;
          processNode(node).then(
            () => {
              runningStats--;
              pump();
            },
            (e) => {
              runningStats--;
              err = e;
              pump();
            },
          );
        }
        if (runningStats === 0) resolve();
      };
      pump();
    });

    if (err) {
      this.destroy();
      this.emit('error', err);
      return;
    }

    if (this.err || this.stopped) {
      this.hashing = false;
      return;
    }

    this.ready = true;
    this.emit('ready');

    // Allow 'ready' listeners (such as make.ts) to flush any nextTick setup
    // before final piece hashing and 'end' fire.
    await new Promise<void>((resolve) => process.nextTick(resolve));
    await filesqueue.drain();
    await Promise.all(this._pendingHashes);
    this._pendingHashes = [];

    if (this.err || this.stopped) {
      this.hashing = false;
      return;
    }

    // Hash the trailing partial piece, if totalSize does not divide evenly.
    if (this.lastPieceLength > 0 && this.lastPieceLength < this.pieceLength) {
      const lastIndex = this.pieces - 1;
      const lastPiece = pieces[lastIndex] as PieceBuffer;
      pieces[lastIndex] = null;
      const buf = await sha1Async(
        (lastPiece.buffer as Buffer).subarray(0, this.lastPieceLength),
      );
      const lastFile = path.join(
        this.dir,
        ...this.files[this.files.length - 1].path,
      );
      this.emit('hash', lastIndex, buf, lastFile, 0, this.lastPieceLength);
    }

    this.hashing = false;
    this._emitEnd();
  }

  /**
   * Uses an already-known file list, such as one from an existing torrent.
   * Order is preserved because it determines the piece hashes.
   */
  private _useFileEntries(entries: FileEntry[]): void {
    this.files = Array.from(entries);
    process.nextTick(() => {
      this._CreateFileTasks();
      this._readyAndStart(() => this._start());
    });
  }

  /**
   * Starts hashing a resolved stream/path list.
   *
   * When every length is known, piece offsets can be planned up front and files
   * are hashed in parallel. If any stream length is unknown, hashing switches
   * to the unknown-length path (parallelizing any 2+ known-length prefix).
   */
  private _beginHashing(items: ResolvedItem[]): void {
    if (items.some((item) => item.length === undefined)) {
      this.unknownLengths = true;
      this.files = [];
      this._readyAndStart(() => this._startSequential(items));
      return;
    }

    this.files = items.map((item) => ({
      length: item.length as number,
      path: item.path,
    }));
    this._CreateFileTasks();

    // Attach stream-backed tasks; path-backed tasks are opened when hashed.
    items.forEach((item, i) => {
      if ('stream' in item) this.filetasks[i].stream = item.stream;
    });

    this._readyAndStart(() => this._start());
  }

  /**
   * Marks the hasher ready, then starts hashing on the next tick.
   */
  private _readyAndStart(start: () => void): void {
    process.nextTick(() => {
      this.ready = true;
      this.emit('ready');
      start();
    });
  }

  // ---------------------------------------------------------------------------
  // Piece planning
  // ---------------------------------------------------------------------------

  /**
   * Plans which pieces each file covers.
   *
   * Files are laid out consecutively, so a file may start partway into a piece
   * and may span several pieces. Each task records its first piece and the
   * offset within that piece.
   */
  _CreateFileTasks(): void {
    let totalSize = 0;
    let piece = 0;
    let offset = 0;

    this.filetasks = [];
    this.files.forEach((task) => {
      this.filetasks.push({
        length: task.length,
        path: task.path,
        piece,
        offset,
      });

      totalSize += task.length;
      piece = Math.floor(totalSize / this.pieceLength);
      offset = totalSize - this.pieceLength * piece;
    });

    this.totalSize = totalSize;
    this.pieces = Math.ceil(totalSize / this.pieceLength);
    // The last piece holds the leftover bytes, or a full piece when the total
    // size divides evenly. A zero-byte torrent has no pieces.
    this.lastPieceLength =
      this.pieces === 0 ? 0 : totalSize - this.pieceLength * (this.pieces - 1);
  }

  // ---------------------------------------------------------------------------
  // Hashing
  // ---------------------------------------------------------------------------

  /**
   * Writes a buffer chunk into one or more piece buffers for a planned task.
   */
  private _writeChunk(
    pieces: Array<PieceBuffer | null>,
    task: FileTask,
    readSoFar: number,
    data: Buffer,
    file: string,
  ): void {
    // A chunk can begin partway through a piece and may span several.
    let pieceIndex =
      task.piece + Math.floor((task.offset + readSoFar) / this.pieceLength);
    const targetStart = (task.offset + readSoFar) % this.pieceLength;
    let sourceWritten = this._writePiece(
      pieces,
      pieceIndex,
      targetStart,
      data,
      0,
      data.length,
      file,
      readSoFar,
    );

    while (sourceWritten < data.length) {
      pieceIndex += 1;
      sourceWritten += this._writePiece(
        pieces,
        pieceIndex,
        0,
        data,
        sourceWritten,
        data.length,
        file,
        readSoFar,
      );
    }
  }

  /**
   * Fast path for small files: reads in one shot via fs.promises.readFile,
   * avoiding ReadStream and StreamSpeed PassThrough allocations.
   */
  private async _hashSmallFile(
    task: FileTask,
    file: string,
    pieces: Array<PieceBuffer | null>,
    onBytes?: (bytes: number) => void,
  ): Promise<void> {
    this.emit('open', file);
    let data: Buffer;
    try {
      data = await fs.promises.readFile(file);
    } catch (err) {
      this.emit('error', err);
      return;
    }
    if (this.err || this.stopped) return;
    if (data.length !== task.length) {
      this.emit(
        'error',
        new Error(
          `Stream length mismatch for "${file}": expected ${task.length} bytes but received ${data.length}`,
        ),
      );
      return;
    }
    if (data.length > 0) {
      this._smallFileMeter.emit('data', data);
      this._writeChunk(pieces, task, 0, data, file);
      onBytes?.(data.length);
    }
  }

  /**
   * Consumes a readable stream with uniform StreamSpeed registration,
   * listener cleanup, and guarded error handling.
   */
  private _consumeStream(
    rs: Readable,
    handlers: {
      onOpen?: () => void;
      onData: (data: Buffer, finish: (err?: Error) => void) => void;
      onEnd: () => Error | undefined;
    },
  ): Promise<void> {
    return new Promise<void>((resolve) => {
      this.streamGroup.add(rs);

      const finish = (err?: Error) => {
        if (handlers.onOpen) rs.removeListener('open', handlers.onOpen);
        rs.removeListener('data', onData);
        rs.removeListener('error', onError);
        rs.removeListener('end', onEnd);
        if (err) {
          // Keep a no-op listener so subsequent errors on the failed stream
          // do not become uncaught exceptions.
          rs.on('error', () => undefined);
          if (!this.err) this.emit('error', err);
        }
        resolve();
      };

      const onData = (chunk: string | Buffer) => {
        handlers.onData(chunk as Buffer, finish);
      };

      const onError = (err: Error) => {
        finish(err);
      };

      const onEnd = () => {
        finish(handlers.onEnd());
      };

      if (handlers.onOpen) rs.on('open', handlers.onOpen);
      rs.on('data', onData);
      rs.on('error', onError);
      rs.on('end', onEnd);
    });
  }

  /**
   * Hashes a single planned task into `pieces`.
   */
  private _hashParallelTask(
    task: FileTask,
    pieces: Array<PieceBuffer | null>,
    onBytes?: (bytes: number) => void,
  ): Promise<void> {
    if (this.err || this.stopped) {
      return Promise.resolve();
    }

    let file: string;
    if (task.filepath) {
      file = task.filepath;
    } else {
      file = path.resolve(this._baseDir, ...task.path);
      const relative = path.relative(this._baseDir, file);
      if (
        relative.startsWith('..') ||
        path.isAbsolute(relative) ||
        !task.path.every((seg) => isValidPathSegment(Buffer.from(seg)))
      ) {
        if (!this.err)
          this.emit('error', new Error(`Path traversal detected: ${file}`));
        return Promise.resolve();
      }
    }

    if (!task.stream && task.length <= SMALL_FILE_THRESHOLD) {
      return this._hashSmallFile(task, file, pieces, onBytes);
    }

    let readSoFar = 0;
    const highWaterMark = Math.min(this.pieceLength, 1024 * 1024);
    const rs = task.stream || fs.createReadStream(file, { highWaterMark });

    return this._consumeStream(rs, {
      onOpen: () => {
        this.emit('open', file);
      },
      onData: (data, finish) => {
        if (this.err) {
          rs.destroy();
          finish();
          return;
        }
        if (readSoFar + data.length > task.length) {
          rs.destroy();
          finish(
            new Error(
              `Stream length mismatch for "${file}": expected ${task.length} bytes but received more`,
            ),
          );
          return;
        }

        this._writeChunk(pieces, task, readSoFar, data, file);
        readSoFar += data.length;
        onBytes?.(data.length);
      },
      onEnd: () => {
        if (readSoFar !== task.length) {
          return new Error(
            `Stream length mismatch for "${file}": expected ${task.length} bytes but received ${readSoFar}`,
          );
        }
        return undefined;
      },
    });
  }

  /**
   * Hashes a fully planned file list in parallel.
   *
   * Only used when every input length is known, since piece offsets must be
   * calculated before reading starts.
   */
  _start(): void {
    if (!this.ready) {
      this.emit('error', new Error('Cannot start before being ready'));
      return;
    }
    // A ready listener may have reported an error, such as no files found.
    if (this.err) return;
    this.hashing = true;
    this.stopped = false;

    const pieces: Array<PieceBuffer | null> = [];
    for (let i = 0; i < this.pieces; i++) {
      pieces[i] = {
        buffer: null,
        length: this.pieceLength,
        bytesWritten: 0,
      };
    }
    const lastPiece = pieces[pieces.length - 1];
    if (lastPiece) {
      lastPiece.length = this.lastPieceLength;
    }

    let totalRead = 0;
    this._initStreamGroup();
    let lastPercent = 0;
    let speed = 0;
    let avg = 0;

    this.streamGroup.on('speed', (s: number, a: number) => {
      speed = s;
      avg = a;
    });

    const onBytes = (bytes: number) => {
      totalRead += bytes;
      const percent = round((totalRead / this.totalSize) * 100, 2);
      if (lastPercent !== percent) {
        this.emit('progress', percent, speed, avg);
        lastPercent = percent;
      }
    };

    const filesqueue = new Queue<FileTask>(
      (task) => this._hashParallelTask(task, pieces, onBytes),
      this.maxFiles,
    );

    void Promise.all(
      this.filetasks.map((filetask) => filesqueue.push(filetask)),
    )
      .then(() => Promise.all(this._pendingHashes))
      .then(() => {
        this._pendingHashes = [];
        this.hashing = false;
        if (this.err || this.stopped) return;
        this._emitEnd();
      });
  }

  /**
   * Hashes inputs when at least one stream length is unknown.
   *
   * Any known-length prefix of 2+ items before the first unknown-length stream
   * is hashed in parallel first, carrying its trailing partial piece into the
   * sequential pass for the remaining items. File entries are recorded as each
   * input finishes so `make` can build metadata once the whole list is read.
   */
  async _startSequential(items: ResolvedItem[]): Promise<void> {
    this.hashing = true;
    this.stopped = false;
    this._initStreamGroup();
    this.totalSize = 0;

    const pieceBuffer = Buffer.allocUnsafe(this.pieceLength);
    let bytesWritten = 0;
    let pieceIndex = 0;

    const firstUnknown = items.findIndex((item) => item.length === undefined);
    let startIndex = 0;

    if (firstUnknown > 1) {
      const prefix = await this._hashKnownPrefix(
        items.slice(0, firstUnknown),
        pieceBuffer,
      );
      if (this.err || this.stopped) {
        this.hashing = false;
        return;
      }
      bytesWritten = prefix.bytesWritten;
      pieceIndex = prefix.pieceIndex;
      startIndex = firstUnknown;
    }

    for (const item of items.slice(startIndex)) {
      if (this.err || this.stopped) break;

      let fileLength = 0;
      const file = path.join(this.dir, ...item.path);
      const rs =
        'stream' in item ? item.stream : fs.createReadStream(item.filepath);

      await this._consumeStream(rs, {
        onData: (data) => {
          fileLength += data.length;
          this.totalSize += data.length;

          // Fill the current piece buffer. Whenever it fills, hash it and
          // continue with the rest of the chunk in the next piece.
          let offset = 0;
          while (offset < data.length) {
            const size = Math.min(
              data.length - offset,
              this.pieceLength - bytesWritten,
            );
            data.copy(pieceBuffer, bytesWritten, offset, offset + size);
            bytesWritten += size;
            offset += size;

            if (bytesWritten === this.pieceLength) {
              const buf = sha1(pieceBuffer);
              this.emit(
                'hash',
                pieceIndex,
                buf,
                file,
                fileLength - data.length + offset - size,
                size,
              );
              pieceIndex++;
              bytesWritten = 0;
            }
          }
        },
        onEnd: () => {
          if (item.length !== undefined && fileLength !== item.length) {
            return new Error(
              `Stream length mismatch for "${file}": expected ${item.length} bytes but received ${fileLength}`,
            );
          }
          this.files.push({
            length: fileLength,
            path: item.path,
          });
          return undefined;
        },
      });
    }

    this.hashing = false;
    if (this.err) return;

    // Hash the final partial piece, if there is one. When the total size
    // divides evenly, the last full piece was already emitted above.
    if (bytesWritten > 0) {
      const lastSlice = pieceBuffer.subarray(0, bytesWritten);
      const buf = sha1(lastSlice);
      const lastFile = path.join(
        this.dir,
        ...this.files[this.files.length - 1].path,
      );
      this.emit('hash', pieceIndex, buf, lastFile, 0, bytesWritten);
      this.lastPieceLength = bytesWritten;
      pieceIndex++;
    } else {
      this.lastPieceLength = this.totalSize === 0 ? 0 : this.pieceLength;
    }
    this.pieces = pieceIndex;
    this._emitEnd();
  }

  /**
   * Hashes a known-length prefix in parallel, emitting full piece hashes and
   * copying any trailing partial piece into `pieceBuffer` for the sequential
   * pass that follows.
   */
  private async _hashKnownPrefix(
    prefix: ResolvedItem[],
    pieceBuffer: Buffer,
  ): Promise<{ bytesWritten: number; pieceIndex: number }> {
    let totalSize = 0;
    const tasks: FileTask[] = prefix.map((item) => {
      const length = item.length as number;
      const piece = Math.floor(totalSize / this.pieceLength);
      const offset = totalSize % this.pieceLength;
      totalSize += length;
      return {
        length,
        path: item.path,
        piece,
        offset,
        stream: 'stream' in item ? item.stream : undefined,
      };
    });

    const fullPieces = Math.floor(totalSize / this.pieceLength);
    const remainder = totalSize % this.pieceLength;
    const pieceCount = fullPieces + (remainder > 0 ? 1 : 0);
    const pieces: Array<PieceBuffer | null> = [];
    for (let i = 0; i < pieceCount; i++) {
      pieces[i] = {
        buffer: null,
        length: this.pieceLength,
        bytesWritten: 0,
      };
    }

    const filesqueue = new Queue<FileTask>(
      (task) => this._hashParallelTask(task, pieces),
      this.maxFiles,
    );

    await Promise.all(tasks.map((task) => filesqueue.push(task)));
    await Promise.all(this._pendingHashes);
    this._pendingHashes = [];
    if (this.err || this.stopped) {
      return { bytesWritten: 0, pieceIndex: 0 };
    }

    for (const task of tasks) {
      this.files.push({
        length: task.length,
        path: task.path,
      });
    }
    this.totalSize = totalSize;

    const trailing = pieces[fullPieces];
    if (trailing?.buffer) {
      trailing.buffer.copy(pieceBuffer, 0, 0, remainder);
    }
    return { bytesWritten: remainder, pieceIndex: fullPieces };
  }

  _writePiece(
    pieces: Array<PieceBuffer | null>,
    index: number,
    offset: number,
    data: Buffer,
    start: number,
    end: number,
    file?: string,
    readSoFar?: number,
  ): number {
    const piece = pieces[index];
    if (!piece) return 0;

    const size = Math.min(end - start, piece.length - offset);

    // Zero-copy fast path when a single chunk covers the entire piece.
    if (offset === 0 && size === piece.length) {
      pieces[index] = null;
      this._pendingHashes.push(
        sha1Async(data.subarray(start, start + size)).then((buf) => {
          this.emit('hash', index, buf, file, readSoFar, size);
        }),
      );
      return size;
    }

    if (piece.buffer === null) {
      piece.buffer = Buffer.allocUnsafe(piece.length);
    }

    // Write data to piece buffer and update bytes written.
    piece.bytesWritten += size;
    data.copy(piece.buffer, offset, start, start + size);

    // Check if piece buffer is full.
    if (piece.bytesWritten === piece.length) {
      pieces[index] = null;
      this._pendingHashes.push(
        sha1Async(piece.buffer).then((buf) => {
          this.emit('hash', index, buf, file, readSoFar, size);
        }),
      );
    }

    return size;
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  /**
   * Pauses all active read streams.
   */
  pause(): boolean {
    if (this.paused || !this.hashing) return false;
    this.paused = true;

    this.streamGroup.getStreams().forEach((rs) => {
      rs.pause();
    });

    return true;
  }

  /**
   * Resumes all active read streams.
   */
  resume(): boolean {
    if (!this.paused) return false;
    this.paused = false;

    this.streamGroup.getStreams().forEach((rs) => {
      rs.resume();
    });

    return true;
  }

  /**
   * Continues hashing if paused or pauses if not.
   */
  toggle(): boolean {
    return this.paused ? this.resume() : this.pause();
  }

  /**
   * Stops hashing completely.
   * Closes file descriptors and does not emit any more events.
   */
  destroy(): boolean {
    if (!this.hashing) return false;
    this.hashing = false;
    this.stopped = true;
    this.paused = false;

    this.streamGroup.getStreams().forEach((rs) => {
      rs.destroy();
    });

    return true;
  }
}
