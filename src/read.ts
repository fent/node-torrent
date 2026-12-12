import fs from 'node:fs';
import type { Readable, Stream } from 'node:stream';
import * as b from 'bencode';

import * as schema from './schema';
import Torrent, { type TorrentMetadata } from './torrent';

export type ReadCallback = (err: Error | null, torrent?: Torrent) => void;

/**
 * Read torrent data. Returns a Promise resolving to a Torrent when no callback
 * is given, or the underlying readable stream when a callback is provided.
 */
function read(
  file: string | Readable | Stream,
  validate?: boolean,
): Promise<Torrent>;
function read(
  file: string | Readable | Stream,
  callback: ReadCallback,
): Readable | Stream;
function read(
  file: string | Readable | Stream,
  validate: boolean,
  callback: ReadCallback,
): Readable | Stream;
function read(
  file: string | Readable | Stream,
  validate: boolean | ReadCallback = true,
  callback?: ReadCallback,
): Promise<Torrent> | Readable | Stream {
  if (typeof validate === 'function') {
    callback = validate;
    validate = true;
  }

  const rs = typeof file === 'string' ? fs.createReadStream(file) : file;
  const run = (cb: ReadCallback) => {
    const chunks: Buffer[] = [];
    const onError = (err: Error) => {
      if ('fd' in rs && typeof rs.fd === 'number') {
        fs.close(rs.fd, () => {});
      }
      cb(err);
    };

    rs.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });

    rs.on('error', onError);

    rs.on('end', () => {
      let result: unknown;
      try {
        result = b.decode(Buffer.concat(chunks));
      } catch (err) {
        onError(err as Error);
        return;
      }
      if (validate) {
        schema.validate(result, cb);
        return;
      }
      cb(null, new Torrent(result as TorrentMetadata));
    });
  };

  if (!callback) {
    return new Promise<Torrent>((resolve, reject) => {
      run((err, torrent) => {
        if (err) reject(err);
        else resolve(torrent as Torrent);
      });
    });
  }

  run(callback);
  return rs;
}

export default read;
