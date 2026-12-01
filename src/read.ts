import fs from 'node:fs';
import type { Readable, Stream } from 'node:stream';
import * as b from 'bencode';

import * as schema from './schema';
import Torrent, { type TorrentMetadata } from './torrent';

export type ReadCallback = (err: Error | null, torrent?: Torrent) => void;

/**
 * Read torrent data.
 */
const read = (
  file: string | Readable | Stream,
  validate: boolean | ReadCallback = true,
  callback?: ReadCallback,
): Readable | Stream => {
  if (typeof validate === 'function') {
    callback = validate;
    validate = true;
  }
  if (!callback) {
    callback = () => {};
  }

  const rs = typeof file === 'string' ? fs.createReadStream(file) : file;
  const chunks: Buffer[] = [];
  const onError = (err: Error) => {
    if ('fd' in rs && typeof rs.fd === 'number') {
      fs.close(rs.fd, () => {});
    }
    callback(err);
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
      schema.validate(result, callback);
      return;
    }
    callback(null, new Torrent(result as TorrentMetadata));
  });

  return rs;
};

export default read;
