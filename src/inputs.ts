import fs from 'node:fs';
import { IncomingMessage } from 'node:http';
import path from 'node:path';
import type { Readable } from 'node:stream';

import Queue from './queue';
import { isValidPathSegment } from './schema';
import * as util from './util';

export interface FileEntry {
  length: number;
  path: string[];
  md5sum?: string;
}

export interface StreamEntry {
  stream: Readable;
  /** Defaults to the stream's inferred path, or the torrent name. */
  path?: string | string[];
  length?: number;
}

export type HasherInput = string | FileEntry | Readable | StreamEntry;
export type StatCallback = (
  file: string,
  found: number,
  pending: number,
) => void;

/**
 * An input resolved to a torrent path. Exactly one source field is set:
 * `stream` for readable inputs or `filepath` for files on disk. `length` stays
 * undefined for streams whose size cannot be inferred.
 */
export type ResolvedItem = {
  path: string[];
  length?: number;
  autoNamed?: boolean;
} & ({ stream: Readable } | { filepath: string });

export const isReadableStream = (val: unknown): val is Readable =>
  typeof val === 'object' &&
  val !== null &&
  typeof (val as Readable).pipe === 'function';

export const isStreamEntry = (val: unknown): val is StreamEntry =>
  typeof val === 'object' && val !== null && 'stream' in val;

export const isStreamInput = (item: unknown): item is Readable | StreamEntry =>
  isReadableStream(item) || isStreamEntry(item);

/**
 * Infers a path from a stream that knows where its data comes from,
 * such as an `fs.ReadStream`.
 */
const inferStreamPath = (stream: Readable): string[] | null => {
  const streamPath = (stream as { path?: unknown }).path;
  if (typeof streamPath === 'string') return [path.basename(streamPath)];
  if (Buffer.isBuffer(streamPath)) {
    return [path.basename(streamPath.toString())];
  }
  return null;
};

const getReadStreamLength = async (
  stream: fs.ReadStream,
): Promise<number | undefined> => {
  // A partially read stream no longer represents its full file.
  if (stream.bytesRead > 0 || !stream.path) return undefined;

  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(stream.path as fs.PathLike);
  } catch {
    return undefined;
  }
  if (!stat.isFile()) return undefined;

  const range = stream as fs.ReadStream & { start?: number; end?: number };
  const start = typeof range.start === 'number' ? range.start : 0;
  const end = Number.isFinite(range.end)
    ? (range.end as number)
    : stat.size - 1;
  const lastByte = Math.min(end, stat.size - 1);
  return Math.max(0, lastByte - start + 1);
};

/**
 * Infers a stream's length when that information is cheap and reliable.
 * `fs.ReadStream` lengths come from the file size, adjusted for any
 * `start`/`end` range. HTTP responses can use `Content-Length`.
 */
const inferStreamLength = (stream: Readable): Promise<number | undefined> => {
  if (stream instanceof fs.ReadStream) return getReadStreamLength(stream);

  if (stream instanceof IncomingMessage) {
    const header = stream.headers['content-length'];
    if (typeof header === 'string') {
      const length = Number.parseInt(header, 10);
      if (Number.isInteger(length) && length >= 0) {
        return Promise.resolve(length);
      }
    }
  }

  return Promise.resolve(undefined);
};

/**
 * Allows arrays of objects with a `path` property to be sorted alphabetically.
 */
export const sortByPath = (a: FileEntry, b: FileEntry): number => {
  const len = Math.min(a.path.length, b.path.length);
  for (let i = 0; i < len; i++) {
    if (a.path[i] < b.path[i]) return -1;
    if (a.path[i] > b.path[i]) return 1;
  }
  return a.path.length - b.path.length;
};

/**
 * Builds a torrent entry for a bare readable stream.
 */
const streamItem = (stream: Readable, baseName: string): ResolvedItem => ({
  stream,
  path: inferStreamPath(stream) ?? [baseName],
  autoNamed: true,
});

/**
 * Builds a torrent entry for a `{ stream, path, length }` input.
 */
const streamEntryItem = (
  entry: StreamEntry,
  baseName: string,
): ResolvedItem => {
  const rawPath = entry.path;
  let itemPath: string[];
  if (rawPath == null) {
    itemPath = inferStreamPath(entry.stream) ?? [baseName];
  } else if (Array.isArray(rawPath)) {
    itemPath = rawPath;
  } else {
    itemPath = util.splitPath(rawPath);
  }

  return {
    stream: entry.stream,
    path: itemPath,
    length: entry.length,
    autoNamed: rawPath == null,
  };
};

const expandDir = async (
  dir: string,
  statQueue: Queue<string, fs.Stats>,
  relPath: string,
  fullPath: string,
  onStat: (filepath: string, isFile: boolean) => void,
): Promise<ResolvedItem[]> => {
  onStat(fullPath, false);
  const entries = await fs.promises.readdir(fullPath, { withFileTypes: true });
  entries.sort((a, b) => Number(a.name > b.name) - Number(a.name < b.name));
  const children = await Promise.all(
    entries.map((dirent) =>
      walkPath(
        dir,
        statQueue,
        path.join(relPath, dirent.name),
        onStat,
        dirent.isDirectory(),
      ),
    ),
  );
  return children.flat();
};

/**
 * Recursively walks a path in parallel. Directories are expanded in sorted order.
 */
const walkPath = async (
  dir: string,
  statQueue: Queue<string, fs.Stats>,
  relPath: string,
  onStat: (filepath: string, isFile: boolean) => void,
  knownDir = false,
): Promise<ResolvedItem[]> => {
  const fullPath = path.join(dir, relPath);
  if (knownDir) {
    return expandDir(dir, statQueue, relPath, fullPath, onStat);
  }

  const stat = await statQueue.push(fullPath);

  if (stat.isFile()) {
    onStat(fullPath, true);
    return [
      {
        path: util.splitPath(relPath),
        length: stat.size,
        filepath: fullPath,
      },
    ];
  }

  if (stat.isDirectory()) {
    return expandDir(dir, statQueue, relPath, fullPath, onStat);
  }

  onStat(fullPath, false);
  return [];
};

/**
 * Validates an input path, then expands it into files in list order.
 */
const collectPath = (
  dir: string,
  statQueue: Queue<string, fs.Stats>,
  input: string,
  onStat: (filepath: string, isFile: boolean) => void,
): Promise<ResolvedItem[]> => {
  const relPath = path.normalize(input);
  if (path.isAbsolute(relPath) || relPath.split(path.sep).includes('..')) {
    return Promise.reject(new Error(`Path traversal detected: ${relPath}`));
  }
  return walkPath(dir, statQueue, relPath, onStat);
};

/**
 * Rejects invalid paths and stream lengths.
 */
const validateItems = (items: ResolvedItem[]): void => {
  for (const item of items) {
    const label = item.path.join('/');
    if (
      item.path.length === 0 ||
      !item.path.every(
        (seg) =>
          typeof seg === 'string' && isValidPathSegment(Buffer.from(seg)),
      )
    ) {
      throw new Error(`Path traversal detected: ${label}`);
    }

    if (
      'stream' in item &&
      item.length !== undefined &&
      (!Number.isInteger(item.length) || item.length < 0)
    ) {
      throw new Error(
        `Invalid stream length for "${label}": must be a non-negative integer`,
      );
    }
  }
};

/**
 * Reserves explicit paths and gives unnamed streams unique suffixes.
 */
const assignNames = (items: ResolvedItem[]): void => {
  const usedPaths = new Set<string>();

  // Explicit paths, including files found on disk, must be unique.
  for (const item of items) {
    if (item.autoNamed) continue;
    const key = item.path.join('/');
    if (usedPaths.has(key)) {
      throw new Error(`Duplicate path: ${key}`);
    }
    usedPaths.add(key);
  }

  // Unnamed streams avoid both disk paths and other stream paths.
  for (const item of items) {
    if (!item.autoNamed) continue;
    const basePath = item.path;
    let candidate = basePath;
    let suffix = 0;
    while (usedPaths.has(candidate.join('/'))) {
      suffix++;
      candidate = [
        ...basePath.slice(0, -1),
        `${basePath[basePath.length - 1]}-${suffix}`,
      ];
    }
    item.path = candidate;
    usedPaths.add(candidate.join('/'));
  }

  // A file path cannot also be a directory prefix of another path.
  for (const item of items) {
    for (let i = 1; i < item.path.length; i++) {
      const prefix = item.path.slice(0, i).join('/');
      if (usedPaths.has(prefix)) {
        throw new Error(`Path conflict: ${prefix}`);
      }
    }
  }
};

/**
 * Resolves streams and paths into a single ordered list of torrent entries.
 *
 * Unlike pure path lists (which are sorted globally), the order of the input
 * list is authoritative here. Directories are expanded in place and their
 * entries are sorted within that directory.
 */
export const resolveInputs = async (
  dir: string,
  list: HasherInput[],
  maxFiles: number,
  onStat: StatCallback,
): Promise<ResolvedItem[]> => {
  const baseName = path.basename(dir) || 'stream';
  const statQueue = new Queue<string, fs.Stats>(
    (filepath) => fs.promises.stat(filepath),
    maxFiles,
  );
  let found = 0;
  const reportStat = (filepath: string, isFile: boolean) => {
    if (isFile) found++;
    onStat(filepath, found, statQueue.length() + statQueue.running());
  };

  const groups = list.map(async (input): Promise<ResolvedItem[]> => {
    if (isReadableStream(input)) {
      return [streamItem(input, baseName)];
    }
    if (isStreamEntry(input)) {
      return [streamEntryItem(input, baseName)];
    }
    if (typeof input === 'string') {
      return collectPath(dir, statQueue, input, reportStat);
    }
    throw new Error('Mixed lists can only contain file paths and streams');
  });

  const items = (await Promise.all(groups)).flat();

  await Promise.all(
    items.map(async (item) => {
      if ('stream' in item && item.length === undefined) {
        item.length = await inferStreamLength(item.stream);
      }
    }),
  );

  validateItems(items);
  assignNames(items);
  return items;
};
