import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { type Readable, Stream } from 'node:stream';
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

/**
 * Hashes a buffer.
 */
const sha1 = (buffer: Buffer): Buffer => {
  return crypto.createHash('sha1').update(buffer).digest();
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
}

export interface PieceBuffer {
  buffer: Buffer | null;
  length: number;
  bytesWritten: number;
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
export default class Hasher extends Stream {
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
   * Stats and expands paths, then plans the piece layout.
   */
  private async _loadPaths(paths: string[]): Promise<void> {
    // Limit how many files are opened while walking the tree.
    const statqueue = new Queue<string, fs.Stats>(
      (filepath) => fs.promises.stat(filepath),
      this.maxFiles,
    );

    let err: unknown = null;
    try {
      await this._getFilesStats(statqueue, paths);
    } catch (e) {
      err = e;
    }

    // Sort even on failure so partially collected files are deterministic.
    this.files = Array.from(this.files).sort(sortByPath);

    if (err) {
      this.emit('error', err);
      return;
    }

    this._CreateFileTasks();
    this._readyAndStart(() => this._start());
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
   * Hashes a single planned task into `pieces`.
   */
  private _hashParallelTask(
    task: FileTask,
    pieces: Array<PieceBuffer | null>,
    onBytes?: (bytes: number) => void,
  ): Promise<void> {
    return new Promise<void>((resolve) => {
      if (this.err || this.stopped) {
        resolve();
        return;
      }

      let readSoFar = 0;
      const baseDir = path.resolve(this.dir);
      const file = path.resolve(baseDir, ...task.path);
      const relative = path.relative(baseDir, file);
      if (
        relative.startsWith('..') ||
        path.isAbsolute(relative) ||
        !task.path.every((seg) => isValidPathSegment(Buffer.from(seg)))
      ) {
        if (!this.err)
          this.emit('error', new Error(`Path traversal detected: ${file}`));
        resolve();
        return;
      }

      const rs = task.stream || fs.createReadStream(file);
      this.streamGroup.add(rs);

      const finish = (err?: Error) => {
        rs.removeListener('open', onOpen);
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

      const onOpen = () => {
        this.emit('open', file);
      };

      const onData = (chunk: string | Buffer) => {
        if (this.err) {
          rs.destroy();
          finish();
          return;
        }
        const data = chunk as Buffer;
        if (readSoFar + data.length > task.length) {
          rs.destroy();
          finish(
            new Error(
              `Stream length mismatch for "${file}": expected ${task.length} bytes but received more`,
            ),
          );
          return;
        }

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

        readSoFar += data.length;
        onBytes?.(data.length);
      };

      const onError = (err: Error) => {
        finish(err);
      };

      const onEnd = () => {
        if (readSoFar !== task.length) {
          finish(
            new Error(
              `Stream length mismatch for "${file}": expected ${task.length} bytes but received ${readSoFar}`,
            ),
          );
          return;
        }
        finish();
      };

      rs.on('open', onOpen);
      rs.on('data', onData);
      rs.on('error', onError);
      rs.on('end', onEnd);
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
    this.streamGroup = new StreamSpeed();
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
    ).then(() => {
      this.hashing = false;
      if (this.err || this.stopped) return;
      this.emit('end');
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
    this.streamGroup = new StreamSpeed();
    this.totalSize = 0;

    const pieceBuffer = Buffer.alloc(this.pieceLength);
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

      await new Promise<void>((resolve) => {
        let fileLength = 0;
        const file = path.join(this.dir, ...item.path);
        const rs =
          'stream' in item ? item.stream : fs.createReadStream(item.filepath);
        this.streamGroup.add(rs);

        const finish = (err?: Error) => {
          rs.removeListener('data', onData);
          rs.removeListener('error', onError);
          rs.removeListener('end', onEnd);
          if (err) {
            rs.on('error', () => undefined);
            if (!this.err) this.emit('error', err);
          }
          resolve();
        };

        const onData = (chunk: string | Buffer) => {
          const data = chunk as Buffer;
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
              const buf = Buffer.from(sha1(pieceBuffer));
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
        };

        const onError = (err: Error) => {
          finish(err);
        };

        const onEnd = () => {
          if (item.length !== undefined && fileLength !== item.length) {
            finish(
              new Error(
                `Stream length mismatch for "${file}": expected ${item.length} bytes but received ${fileLength}`,
              ),
            );
            return;
          }
          this.files.push({
            length: fileLength,
            path: item.path,
          });
          finish();
        };

        rs.on('data', onData);
        rs.on('error', onError);
        rs.on('end', onEnd);
      });
    }

    this.hashing = false;
    if (this.err) return;

    // Hash the final partial piece, if there is one. When the total size
    // divides evenly, the last full piece was already emitted above.
    if (bytesWritten > 0) {
      const lastSlice = pieceBuffer.subarray(0, bytesWritten);
      const buf = Buffer.from(sha1(lastSlice));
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
    this.emit('end');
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
    if (piece.buffer === null) {
      piece.buffer = Buffer.alloc(piece.length);
    }

    // Write data to piece buffer and update bytes written.
    const size = Math.min(end - start, piece.length - offset);
    piece.bytesWritten += size;
    data.copy(piece.buffer, offset, start, start + size);

    // Check if piece buffer is full.
    if (piece.bytesWritten === piece.length) {
      pieces[index] = null;
      const buf = Buffer.from(sha1(piece.buffer));
      this.emit('hash', index, buf, file, readSoFar, size);
    }

    return size;
  }

  // ---------------------------------------------------------------------------
  // Path statting and lifecycle
  // ---------------------------------------------------------------------------

  /**
   * Recursively traverses files to call fs.stat on them.
   * Will add all files in folders if any are encountered.
   */
  async _getFilesStats(
    statQueue: Queue<string, fs.Stats>,
    list: string[],
  ): Promise<void> {
    await Promise.all(list.map((file) => this._getFileStat(statQueue, file)));
  }

  /**
   * Stat is needed to know file size.
   */
  async _getFileStat(
    statQueue: Queue<string, fs.Stats>,
    file: string,
  ): Promise<void> {
    const filepath = path.join(this.dir, file);
    const stat = await statQueue.push(filepath);

    if (stat.isDirectory()) {
      this.emit(
        'stat',
        filepath,
        this.files.length,
        statQueue.length() + statQueue.running(),
      );
      const dirfiles = await fs.promises.readdir(filepath);
      const subfiles = dirfiles.map((dirfile) => path.join(file, dirfile));
      await this._getFilesStats(statQueue, subfiles);
    } else if (stat.isFile()) {
      this.files.push({
        length: stat.size,
        path: util.splitPath(file),
      });
      this.emit(
        'stat',
        filepath,
        this.files.length,
        statQueue.length() + statQueue.running(),
      );
    } else {
      this.emit(
        'stat',
        filepath,
        this.files.length,
        statQueue.length() + statQueue.running(),
      );
    }
  }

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
