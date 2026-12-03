import fs from 'node:fs';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import stream from 'node:stream';
import { expect } from 'chai';
import Hasher from '../src/hasher';

describe('Hasher', () => {
  const folder = path.join(__dirname, 'files');

  it('Emits error if dir cannot be accessed', (done) => {
    const hasher = new Hasher('/non/existent/directory', ['file.txt']);
    hasher.on('error', (err) => {
      expect(err).to.be.an('error');
      done();
    });
  });

  it('Sets this.err when stopOnErr is true', (done) => {
    const hasher = new Hasher('/non/existent/directory', ['file.txt'], null, {
      stopOnErr: true,
    });
    hasher.on('error', (err) => {
      expect(hasher.err).to.equal(err);
      done();
    });
  });

  it('Emits error if _start is called before ready', (done) => {
    const hasher = new Hasher(folder, ['click.jpg']);
    hasher.on('error', (err) => {
      expect(err.message).to.equal('Cannot start before being ready');
      done();
    });
    hasher._start();
  });

  it('Handles pause, resume, toggle, and destroy lifecycle', (done) => {
    const hasher = new Hasher(folder, ['click.jpg']);

    expect(hasher.pause()).to.be.false;
    expect(hasher.resume()).to.be.false;
    expect(hasher.destroy()).to.be.false;

    hasher.on('open', () => {
      expect(hasher.pause()).to.be.true;
      expect(hasher.pause()).to.be.false;
      expect(hasher.resume()).to.be.true;
      expect(hasher.resume()).to.be.false;

      // toggle when not paused -> pauses
      expect(hasher.toggle()).to.be.true;
      expect(hasher.paused).to.be.true;

      // toggle when paused -> resumes
      expect(hasher.toggle()).to.be.true;
      expect(hasher.paused).to.be.false;

      expect(hasher.destroy()).to.be.true;
      expect(hasher.stopped).to.be.true;
      expect(hasher.hashing).to.be.false;
      done();
    });
  });

  it('Splits large chunks across multiple pieces with small pieceLength', (done) => {
    // 512 bytes piece length means a standard 64KB read chunk spans many pieces
    const hasher = new Hasher(folder, ['click.jpg'], 512);
    let pieceCount = 0;

    hasher.on('hash', () => {
      pieceCount++;
    });

    hasher.on('end', () => {
      expect(pieceCount).to.be.greaterThan(10);
      done();
    });

    hasher.on('error', done);
  });

  it('Handles read stream error during hashing', (done) => {
    const origCreateReadStream = fs.createReadStream;
    let streamCreated = false;

    (
      fs as unknown as {
        createReadStream: (...args: unknown[]) => fs.ReadStream;
      }
    ).createReadStream = (...args: unknown[]) => {
      const rs = (
        origCreateReadStream as (...a: unknown[]) => fs.ReadStream
      ).apply(fs, args);
      if (!streamCreated) {
        streamCreated = true;
        process.nextTick(() => {
          rs.emit('error', new Error('Simulated read error'));
        });
      }
      return rs;
    };

    const hasher = new Hasher(folder, ['click.jpg']);

    hasher.on('error', (err) => {
      (
        fs as unknown as { createReadStream: typeof fs.createReadStream }
      ).createReadStream = origCreateReadStream;
      expect(err.message).to.equal('Simulated read error');
      done();
    });
  });

  it('Sorts paths of different lengths with same prefix', (done) => {
    const origStat = fs.promises.stat;
    const seen: string[] = [];
    fs.promises.stat = (async (p: fs.PathLike) => {
      seen.push(path.relative(folder, String(p)));
      return {
        isDirectory: () => false,
        isFile: () => false,
      };
    }) as unknown as typeof fs.promises.stat;

    const hasher = new Hasher(
      folder,
      ['b', 'sub/file.txt', 'a', 'sub'],
      undefined,
      { maxFiles: 1 },
    );

    hasher.on('ready', () => {
      fs.promises.stat = origStat;
      expect(seen).to.deep.equal(['a', 'b', 'sub', 'sub/file.txt']);
      done();
    });
  });

  it('Does not re-emit progress when percent has not changed', (done) => {
    const origCreateReadStream = fs.createReadStream;
    (
      fs as unknown as { createReadStream: () => stream.PassThrough }
    ).createReadStream = () => {
      const rs = new stream.PassThrough();
      process.nextTick(() => {
        rs.emit('open');
        rs.write(Buffer.from('a'));
        rs.write(Buffer.from('b'));
        rs.end(Buffer.alloc(87580));
      });
      return rs;
    };
    const hasher = new Hasher(folder, ['click.jpg']);
    hasher.on('end', () => {
      (
        fs as unknown as { createReadStream: typeof fs.createReadStream }
      ).createReadStream = origCreateReadStream;
      done();
    });
  });

  it('Handles error in _getFileStat when stat fails', (done) => {
    const hasher = new Hasher(folder, ['nonexistent.txt']);
    hasher.on('error', (err) => {
      expect(err).to.be.an('error');
      done();
    });
  });

  it('Handles error in _getFileStat when readdir fails', (done) => {
    const origReaddir = fs.promises.readdir;
    fs.promises.readdir = async () => {
      throw new Error('Simulated readdir error');
    };
    const hasher = new Hasher(folder, ['.']);
    hasher.on('error', (err) => {
      fs.promises.readdir = origReaddir;
      expect(err.message).to.equal('Simulated readdir error');
      done();
    });
  });

  it('Ignores items that are neither file nor directory', (done) => {
    const origStat = fs.promises.stat;
    fs.promises.stat = (async () => {
      fs.promises.stat = origStat;
      return {
        isDirectory: () => false,
        isFile: () => false,
      };
    }) as unknown as typeof fs.promises.stat;
    const hasher = new Hasher(folder, ['special']);
    hasher.on('ready', () => {
      expect(hasher.files.length).to.equal(0);
      hasher.destroy();
      done();
    });
  });

  it('Returns early from _writePiece if piece does not exist', () => {
    const hasher = new Hasher(folder, ['click.jpg']);
    expect(hasher._writePiece([], 0, 0, Buffer.alloc(0), 0, 0)).to.equal(0);
  });

  it('Emits error when task path attempts path traversal', (done) => {
    const maliciousTask = [{ length: 10, path: ['..', 'secret.txt'] }];
    const hasher = new Hasher(folder, maliciousTask);
    hasher.on('error', (err) => {
      expect(err.message).to.contain('Path traversal detected');
      done();
    });
  });

  it('Emits error when directory input attempts path traversal', (done) => {
    const hasher = new Hasher(folder, ['../torrents'], undefined, {
      stopOnErr: true,
    });
    hasher.on('error', (err) => {
      expect(err.message).to.contain('Path traversal detected');
      done();
    });
  });

  it('Emits error when absolute directory input attempts path traversal', (done) => {
    const absDir = path.resolve(folder, '../torrents');
    const hasher = new Hasher(folder, [absDir], undefined, {
      stopOnErr: true,
    });
    hasher.on('error', (err) => {
      expect(err.message).to.contain('Path traversal detected');
      done();
    });
  });

  it('Emits error when stream task path attempts path traversal', (done) => {
    const maliciousTask = [
      {
        stream: new stream.PassThrough(),
        length: 10,
        path: ['..', 'secret.txt'],
      },
    ];
    const hasher = new Hasher(folder, maliciousTask);
    hasher.on('error', (err) => {
      expect(err.message).to.contain('Path traversal detected');
      done();
    });
  });

  it('Emits error when a stream path is empty', (done) => {
    const hasher = new Hasher(folder, [
      { stream: new stream.PassThrough(), path: [] },
    ]);
    hasher.on('error', (err) => {
      expect(err.message).to.contain('Path traversal detected');
      done();
    });
  });

  it('Emits error when a stream path has non-string segments', (done) => {
    const hasher = new Hasher(folder, [
      {
        stream: new stream.PassThrough(),
        path: [1] as unknown as string[],
      },
    ]);
    hasher.on('error', (err) => {
      expect(err.message).to.contain('Path traversal detected');
      done();
    });
  });

  it('Falls back to "stream" when the directory has no basename', (done) => {
    const pt = new stream.PassThrough();
    const hasher = new Hasher('/', [pt]);
    hasher.on('end', () => {
      expect(hasher.files[0].path).to.deep.equal(['stream']);
      done();
    });
    pt.end(Buffer.alloc(10));
  });

  it('Stops other in-flight streams after an error', (done) => {
    const first = new stream.PassThrough();
    const second = new stream.PassThrough();
    const third = new stream.PassThrough();
    const hasher = new Hasher(
      folder,
      [
        { stream: first, path: 'first.txt', length: 5 },
        { stream: second, path: 'second.txt', length: 5 },
        { stream: third, path: 'third.txt', length: 5 },
      ],
      null,
      { maxFiles: 2, stopOnErr: true },
    );
    hasher.on('ready', () => {
      setImmediate(() => {
        first.emit('error', new Error('boom'));
        first.emit('error', new Error('boom again'));
        first.write(Buffer.alloc(1));
        first.end();
      });
    });
    hasher.on('error', (err) => {
      expect(err.message).to.equal('boom');
      second.write(Buffer.alloc(5));
      setImmediate(() => {
        expect(second.destroyed).to.equal(true);
        done();
      });
    });
  });

  it('Only emits the first error when stopOnErr is true', (done) => {
    const first = new stream.PassThrough();
    const second = new stream.PassThrough();
    const hasher = new Hasher(
      folder,
      [
        { stream: first, path: 'first.txt', length: 5 },
        { stream: second, path: 'second.txt', length: 5 },
      ],
      null,
      { maxFiles: 2, stopOnErr: true },
    );
    let errors = 0;
    hasher.on('error', () => {
      errors++;
    });
    hasher.on('ready', () => {
      setImmediate(() => {
        first.emit('error', new Error('one'));
        second.emit('error', new Error('two'));
        setImmediate(() => {
          expect(errors).to.equal(1);
          done();
        });
      });
    });
  });

  it('Stops processing remaining unknown-length streams after an error', (done) => {
    const first = new stream.PassThrough();
    const second = new stream.PassThrough();
    let secondRead = false;
    second.on('data', () => {
      secondRead = true;
    });
    const hasher = new Hasher(folder, [first, second], null, {
      stopOnErr: true,
    });
    hasher.on('ready', () => {
      setImmediate(() => {
        first.emit('error', new Error('boom'));
        first.emit('error', new Error('boom again'));
        first.write(Buffer.alloc(1));
        first.end();
      });
    });
    hasher.on('error', (err) => {
      expect(err.message).to.equal('boom');
      setImmediate(() => {
        expect(secondRead).to.equal(false);
        done();
      });
    });
  });

  it('Infers a path and length from an fs.ReadStream with a Buffer path', (done) => {
    const rs = fs.createReadStream(Buffer.from(path.join(folder, 'click.jpg')));
    const hasher = new Hasher(folder, [rs]);
    hasher.on('ready', () => {
      expect(hasher.unknownLengths).to.be.false;
      expect(hasher.files[0].path).to.deep.equal(['click.jpg']);
      expect(hasher.files[0].length).to.equal(87582);
    });
    hasher.on('end', done);
    hasher.on('error', done);
  });

  it('Does not infer a length from a partially read stream', (done) => {
    const rs = fs.createReadStream(path.join(folder, 'click.jpg'));
    rs.once('data', (chunk) => {
      rs.pause();
      const hasher = new Hasher(folder, [rs]);
      hasher.on('ready', () => {
        expect(hasher.unknownLengths).to.be.true;
        expect(hasher.files).to.deep.equal([]);
        rs.resume();
      });
      hasher.on('end', () => {
        expect(hasher.files[0].length).to.equal(87582 - chunk.length);
        done();
      });
      hasher.on('error', done);
    });
  });

  it('Does not infer a length when an fs.ReadStream has no path', (done) => {
    fs.open(path.join(folder, 'click.jpg'), 'r', (err, fd) => {
      if (err) return done(err);
      const rs = fs.createReadStream('', { fd });
      const hasher = new Hasher(folder, [rs]);
      hasher.on('ready', () => {
        expect(hasher.unknownLengths).to.be.true;
      });
      hasher.on('end', () => {
        expect(hasher.files[0]).to.deep.equal({
          length: 87582,
          path: ['files'],
        });
        done();
      });
      hasher.on('error', done);
    });
  });

  it('Falls back to unknown length when stat fails', (done) => {
    const originalStat = fs.promises.stat;
    fs.promises.stat = async () => {
      fs.promises.stat = originalStat;
      throw new Error('stat boom');
    };
    const rs = fs.createReadStream(path.join(folder, 'click.jpg'));
    const hasher = new Hasher(folder, [rs]);
    hasher.on('ready', () => {
      expect(hasher.unknownLengths).to.be.true;
    });
    hasher.on('end', done);
    hasher.on('error', (err) => {
      fs.promises.stat = originalStat;
      done(err);
    });
  });

  it('Falls back to unknown length when stat is not a file', (done) => {
    const originalStat = fs.promises.stat;
    fs.promises.stat = (async () => {
      fs.promises.stat = originalStat;
      return { isFile: () => false };
    }) as unknown as typeof fs.promises.stat;
    const rs = fs.createReadStream(path.join(folder, 'click.jpg'));
    const hasher = new Hasher(folder, [rs]);
    hasher.on('ready', () => {
      expect(hasher.unknownLengths).to.be.true;
    });
    hasher.on('end', done);
    hasher.on('error', (err) => {
      fs.promises.stat = originalStat;
      done(err);
    });
  });

  it('Infers length from an HTTP Content-Length header', (done) => {
    const res = new IncomingMessage(new Socket());
    res.headers = { 'content-length': '10' };
    const hasher = new Hasher(folder, [res]);
    hasher.on('ready', () => {
      expect(hasher.unknownLengths).to.be.false;
      expect(hasher.files[0].length).to.equal(10);
    });
    hasher.on('end', done);
    hasher.on('error', done);
    res.push(Buffer.alloc(10));
    res.push(null);
  });

  it('Ignores a non-string Content-Length header', (done) => {
    const res = new IncomingMessage(new Socket());
    res.headers = { 'content-length': 10 as unknown as string };
    const hasher = new Hasher(folder, [res]);
    hasher.on('ready', () => {
      expect(hasher.unknownLengths).to.be.true;
    });
    hasher.on('end', done);
    hasher.on('error', done);
    res.push(Buffer.alloc(10));
    res.push(null);
  });

  it('Ignores an invalid Content-Length header', (done) => {
    const res = new IncomingMessage(new Socket());
    res.headers = { 'content-length': 'not-a-number' };
    const hasher = new Hasher(folder, [res]);
    hasher.on('ready', () => {
      expect(hasher.unknownLengths).to.be.true;
    });
    hasher.on('end', done);
    hasher.on('error', done);
    res.push(Buffer.alloc(10));
    res.push(null);
  });

  it('Ignores a negative Content-Length header', (done) => {
    const res = new IncomingMessage(new Socket());
    res.headers = { 'content-length': '-1' };
    const hasher = new Hasher(folder, [res]);
    hasher.on('ready', () => {
      expect(hasher.unknownLengths).to.be.true;
    });
    hasher.on('end', done);
    hasher.on('error', done);
    res.push(Buffer.alloc(10));
    res.push(null);
  });

  it('Infers only the lengths that are missing', (done) => {
    const explicit = new stream.PassThrough();
    const file = fs.createReadStream(path.join(folder, 'click.jpg'));
    const hasher = new Hasher(folder, [
      { stream: explicit, path: 'explicit.txt', length: 10 },
      { stream: file, path: 'click.jpg' },
    ]);
    hasher.on('ready', () => {
      expect(hasher.unknownLengths).to.be.false;
      expect(hasher.files).to.deep.equal([
        { length: 10, path: ['explicit.txt'] },
        { length: 87582, path: ['click.jpg'] },
      ]);
    });
    hasher.on('end', done);
    hasher.on('error', done);
    explicit.end(Buffer.alloc(10));
  });

  it('Stats mixed list paths in parallel and ignores non-file entries', (done) => {
    const originalStat = fs.promises.stat;
    let active = 0;
    let maxActive = 0;

    fs.promises.stat = (async (p: fs.PathLike) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active--;
      if (String(p).endsWith('special')) {
        return { isFile: () => false, isDirectory: () => false };
      }
      return originalStat(p);
    }) as unknown as typeof fs.promises.stat;

    const pt = new stream.PassThrough();
    const hasher = new Hasher(folder, [
      'click.jpg',
      'special',
      'heart.jpg',
      { stream: pt, path: 'extra.bin', length: 4 },
    ]);

    hasher.on('ready', () => {
      fs.promises.stat = originalStat;
      expect(maxActive).to.be.greaterThan(1);
      expect(hasher.files.map((f) => f.path)).to.deep.equal([
        ['click.jpg'],
        ['heart.jpg'],
        ['extra.bin'],
      ]);
    });
    hasher.on('end', done);
    hasher.on('error', (err) => {
      fs.promises.stat = originalStat;
      done(err);
    });
    pt.end(Buffer.alloc(4));
  });

  it('Hashes known-length prefix in parallel before an unknown-length stream', (done) => {
    const s1 = new stream.PassThrough();
    const s2 = new stream.PassThrough();
    const tail = new stream.PassThrough();
    const buf1 = Buffer.alloc(20000, 1);
    const buf2 = Buffer.alloc(10000, 2);
    const bufTail = Buffer.alloc(5000, 3);
    const hashes = new Map<number, Buffer>();
    let s2ReadBeforeS1Ended = false;

    const hasher = new Hasher(
      folder,
      [
        { stream: s1, path: 'a.bin', length: buf1.length },
        { stream: s2, path: 'b.bin', length: buf2.length },
        { stream: tail, path: 'c.bin' },
      ],
      16384,
    );

    s2.on('resume', () => {
      s2ReadBeforeS1Ended = true;
    });

    hasher.on('hash', (index: number, hash: Buffer) => {
      hashes.set(index, hash);
    });

    hasher.on('ready', () => {
      // End s2 before s1 to prove parallel prefix reading.
      s2.end(buf2);
      process.nextTick(() => {
        s1.end(buf1);
        tail.end(bufTail);
      });
    });

    hasher.on('end', () => {
      expect(s2ReadBeforeS1Ended).to.be.true;
      expect(hasher.pieces).to.equal(3);
      expect(hasher.files).to.deep.equal([
        { length: buf1.length, path: ['a.bin'] },
        { length: buf2.length, path: ['b.bin'] },
        { length: bufTail.length, path: ['c.bin'] },
      ]);
      const all = Buffer.concat([buf1, buf2, bufTail]);
      const crypto = require('node:crypto');
      for (let i = 0; i < 3; i++) {
        const expected = crypto
          .createHash('sha1')
          .update(all.subarray(i * 16384, (i + 1) * 16384))
          .digest();
        expect(hashes.get(i)).to.deep.equal(expected);
      }
      done();
    });
    hasher.on('error', done);
  });

  it('Handles exact piece boundary between parallel prefix and unknown tail', (done) => {
    const s1 = new stream.PassThrough();
    const s2 = new stream.PassThrough();
    const tail = new stream.PassThrough();
    const hasher = new Hasher(
      folder,
      [
        { stream: s1, path: 'a.bin', length: 8192 },
        { stream: s2, path: 'b.bin', length: 8192 },
        { stream: tail, path: 'c.bin' },
      ],
      16384,
    );

    hasher.on('end', () => {
      expect(hasher.pieces).to.equal(2);
      expect(hasher.lastPieceLength).to.equal(100);
      done();
    });
    hasher.on('error', done);
    s1.end(Buffer.alloc(8192, 4));
    s2.end(Buffer.alloc(8192, 5));
    tail.end(Buffer.alloc(100, 6));
  });

  it('Stops on error or length mismatch in parallel prefix', (done) => {
    const cases: Array<{
      name: string;
      run: (
        s1: stream.PassThrough,
        s2: stream.PassThrough,
        s3: stream.PassThrough,
      ) => void;
      match: string;
    }> = [
      {
        name: 'too long',
        run: (s1, s2, s3) => {
          s1.write(Buffer.alloc(20));
          s2.write(Buffer.alloc(5));
          s3.end(Buffer.alloc(10));
        },
        match: 'received more',
      },
      {
        name: 'too short',
        run: (s1, s2, s3) => {
          s1.end(Buffer.alloc(5));
          s2.end(Buffer.alloc(10));
          s3.end(Buffer.alloc(10));
        },
        match: 'expected 10 bytes but received 5',
      },
      {
        name: 'stream error',
        run: (s1, s2, s3) => {
          s1.emit('error', new Error('prefix boom'));
          s2.write(Buffer.alloc(1));
          s3.end(Buffer.alloc(10));
        },
        match: 'prefix boom',
      },
    ];

    let remaining = cases.length;
    for (const tc of cases) {
      const s1 = new stream.PassThrough();
      const s2 = new stream.PassThrough();
      const s3 = new stream.PassThrough();
      const tail = new stream.PassThrough();
      const hasher = new Hasher(
        folder,
        [
          { stream: s1, path: 'a.bin', length: 10 },
          { stream: s2, path: 'b.bin', length: 10 },
          { stream: s3, path: 'c.bin', length: 10 },
          { stream: tail, path: 'tail.bin' },
        ],
        16384,
        { maxFiles: 2, stopOnErr: true },
      );

      hasher.on('ready', () => {
        setImmediate(() => tc.run(s1, s2, s3));
      });
      hasher.on('error', (err) => {
        expect(err.message).to.contain(tc.match);
        remaining--;
        if (remaining === 0) done();
      });
    }
  });

  it('Emits stat events during pure-path discovery before ready', (done) => {
    const hasher = new Hasher(folder, ['.']);
    const events: Array<{ file: string; found: number; pending: number }> = [];
    let readyFired = false;

    hasher.on('stat', (file: string, found: number, pending: number) => {
      expect(readyFired).to.be.false;
      events.push({ file, found, pending });
    });

    hasher.on('ready', () => {
      readyFired = true;
      expect(events.length).to.be.greaterThan(hasher.files.length);
      expect(events[events.length - 1].found).to.equal(hasher.files.length);
      for (const ev of events) {
        expect(ev.file).to.be.a('string');
        expect(ev.found >= 0).to.be.true;
        expect(ev.pending >= 0).to.be.true;
      }
      hasher.destroy();
      done();
    });
  });

  it('Emits stat events during mixed-list discovery before ready', (done) => {
    const pt = new stream.PassThrough();
    pt.end(Buffer.from('hello'));
    const hasher = new Hasher(folder, [
      '.',
      { stream: pt, path: 'extra.txt', length: 5 },
    ]);
    const events: Array<{ file: string; found: number; pending: number }> = [];
    let readyFired = false;

    hasher.on('stat', (file: string, found: number, pending: number) => {
      expect(readyFired).to.be.false;
      events.push({ file, found, pending });
    });

    hasher.on('ready', () => {
      readyFired = true;
      expect(events.length).to.be.greaterThan(0);
      // Files discovered by statting (excludes the stream entry)
      expect(events[events.length - 1].found).to.equal(hasher.files.length - 1);
      for (const ev of events) {
        expect(ev.file).to.be.a('string');
        expect(ev.found >= 0).to.be.true;
        expect(ev.pending >= 0).to.be.true;
      }
      hasher.destroy();
      done();
    });
  });

  it('Starts hashing leading files before statting finishes', (done) => {
    const origStat = fs.promises.stat;
    let releaseSlowStat: (() => void) | null = null;
    fs.promises.stat = (async (p: fs.PathLike) => {
      const target = String(p);
      if (target.endsWith('heart.jpg')) {
        await new Promise<void>((resolve) => {
          releaseSlowStat = resolve;
        });
      }
      return origStat(p);
    }) as unknown as typeof fs.promises.stat;

    const hasher = new Hasher(folder, ['click.jpg', 'heart.jpg'], 16384);
    let readyFired = false;
    let openedBeforeReady = false;
    let hashedBeforeReady = false;

    hasher.on('open', () => {
      if (!readyFired) openedBeforeReady = true;
    });

    hasher.on('hash', () => {
      if (!readyFired) {
        hashedBeforeReady = true;
        if (releaseSlowStat) {
          releaseSlowStat();
          releaseSlowStat = null;
        }
      }
    });

    hasher.on('ready', () => {
      readyFired = true;
      expect(openedBeforeReady).to.be.true;
      expect(hashedBeforeReady).to.be.true;
    });

    hasher.on('end', () => {
      fs.promises.stat = origStat;
      expect(hasher.files.length).to.equal(2);
      done();
    });
  });

  it('Stops cleanly if destroyed during statting', (done) => {
    const hasher = new Hasher(folder, ['.'], undefined, { maxFiles: 1 });
    let endFired = false;
    hasher.on('stat', () => {
      hasher.destroy();
    });
    hasher.on('end', () => {
      endFired = true;
    });
    setTimeout(() => {
      expect(hasher.stopped).to.be.true;
      expect(endFired).to.be.false;
      done();
    }, 50);
  });

  it('Skips fs.stat on subdirectories discovered via readdir withFileTypes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nt-dirent-'));
    const subDir = path.join(tmpDir, 'sub');
    fs.mkdirSync(subDir);
    fs.writeFileSync(path.join(subDir, 'b.txt'), 'bbb');
    fs.writeFileSync(path.join(subDir, 'a.txt'), 'aaa');

    const origStat = fs.promises.stat;
    const stattedPaths: string[] = [];
    fs.promises.stat = (async (p: fs.PathLike) => {
      stattedPaths.push(String(p));
      return origStat(p);
    }) as unknown as typeof fs.promises.stat;

    try {
      // Pure-path walk
      await new Promise<void>((resolve, reject) => {
        const hasher = new Hasher(tmpDir, ['.']);
        hasher.on('error', reject);
        hasher.on('end', () => {
          expect(hasher.files.map((f) => f.path)).to.deep.equal([
            ['sub', 'a.txt'],
            ['sub', 'b.txt'],
          ]);
          resolve();
        });
      });
      expect(stattedPaths.includes(subDir)).to.be.false;

      // Mixed-list walk
      stattedPaths.length = 0;
      const pt = new stream.PassThrough();
      pt.end(Buffer.from('ccc'));
      await new Promise<void>((resolve, reject) => {
        const hasher = new Hasher(tmpDir, [
          '.',
          { stream: pt, path: 'c.txt', length: 3 },
        ]);
        hasher.on('error', reject);
        hasher.on('end', () => {
          expect(hasher.files.map((f) => f.path)).to.deep.equal([
            ['sub', 'a.txt'],
            ['sub', 'b.txt'],
            ['c.txt'],
          ]);
          resolve();
        });
      });
      expect(stattedPaths.includes(subDir)).to.be.false;
    } finally {
      fs.promises.stat = origStat;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Handles read error and length mismatch in small-file fast path', async () => {
    const origReadFile = fs.promises.readFile;

    try {
      // Read error on small file
      fs.promises.readFile = (async () => {
        throw new Error('Simulated small read error');
      }) as unknown as typeof fs.promises.readFile;

      await new Promise<void>((resolve) => {
        const hasher = new Hasher(folder, ['heart.jpg']);
        hasher.on('error', (err) => {
          expect(err.message).to.equal('Simulated small read error');
          resolve();
        });
      });

      // Length mismatch on small file
      fs.promises.readFile = (async () =>
        Buffer.from('short')) as unknown as typeof fs.promises.readFile;

      await new Promise<void>((resolve) => {
        const hasher = new Hasher(folder, ['heart.jpg']);
        hasher.on('error', (err) => {
          expect(err.message).to.contain('Stream length mismatch');
          resolve();
        });
      });
    } finally {
      fs.promises.readFile = origReadFile;
    }
  });

  it('Includes small files in progress speed reporting', (done) => {
    const hasher = new Hasher(folder, ['heart.jpg']);
    let maxSpeed = 0;
    hasher.on('progress', (_percent: number, speed: number) => {
      if (speed > maxSpeed) maxSpeed = speed;
    });
    hasher.on('end', () => {
      expect(maxSpeed).to.be.greaterThan(0);
      done();
    });
    hasher.on('error', done);
  });
});
