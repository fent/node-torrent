import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { expect } from 'chai';
import * as nt from '../src';
import type Torrent from '../src/torrent';

const file1 = path.join(__dirname, 'torrents', 'ubuntu.torrent');
const output1 = path.join(__dirname, 'result', 'new.torrent');
const output2 = path.join(__dirname, 'result', 'ubuntu.copy.torrent');
const tracker = 'http://faketracker.com';
const folder = path.join(__dirname, 'files');
const files = ['click.jpg'];
const options = { pieceLength: 18 /* 256 KB */, private: true };

describe('Make', () => {
  describe('Make a torrent file', () => {
    let torrent!: Torrent;

    before((done) => {
      nt.make(tracker, folder, files, options, (err, result) => {
        if (err || !result) return done(err);
        torrent = result;
        done();
      });
    });

    it('Info hash matches torrent previously made by mktorrent', () => {
      expect(torrent.infoHash()).to.equal(
        '2fff646b166f37f4fd131778123b25a01639e0b3',
      );
    });
  });

  describe('Make a torrent file with folder, files, and pipe to read', () => {
    let torrent!: Torrent;

    before((done) => {
      const rs = nt.make(tracker, folder, ['.']);
      rs.on('error', done);

      nt.read(rs, (err, result) => {
        if (err || !result) return done(err);
        torrent = result;
        done();
      });
    });

    it('Info hash matches', () => {
      expect(torrent.infoHash()).to.equal(
        'c4397e42eb43c9801017a709eb7bce5e3b27aaf9',
      );
    });
  });

  describe('Make and write a torrent file with just the folder', () => {
    let torrent!: Torrent;

    before((done) => {
      const rs = nt.makeWrite(output1, tracker, folder);
      rs.on('error', done);

      nt.read(rs, (err, result) => {
        if (err || !result) return done(err);
        torrent = result;

        // Clean up the created file
        fs.unlink(output1, () => {
          done();
        });
      });
    });

    it('Info hash matches', () => {
      expect(torrent.infoHash()).to.equal(
        'c4397e42eb43c9801017a709eb7bce5e3b27aaf9',
      );
    });
  });

  describe('Read', () => {
    let torrent!: Torrent;

    before((done) => {
      nt.read(file1, (err, result) => {
        if (err || !result) return done(err);
        torrent = result;
        done();
      });
    });

    it('Info hash from read file matches', () => {
      expect(torrent.metadata).to.be.an('object');
      expect(torrent.infoHash()).to.equal(
        'a38d02c287893842a32825aa866e00828a318f07',
      );
    });

    describe('then write new torrent file', () => {
      let writtenTorrent!: Torrent;

      before((done) => {
        const ws = torrent.createWriteStream(output2);
        ws.on('error', done);

        ws.on('close', () => {
          nt.read(output2, (err, result) => {
            if (err || !result) return done(err);
            writtenTorrent = result;

            // Clean up the created file
            fs.unlink(output2, () => {
              done();
            });
          });
        });
      });

      it('Info hash from read file matches', () => {
        expect(writtenTorrent.metadata).to.be.an('object');
        expect(writtenTorrent.infoHash()).to.equal(
          'a38d02c287893842a32825aa866e00828a318f07',
        );
      });
    });
  });

  describe('Arguments and options handling', () => {
    it('Supports callback as 3rd argument', (done) => {
      nt.make(tracker, folder, (err, torrent) => {
        expect(err).to.be.null;
        expect(torrent).to.be.an('object');
        done();
      });
    });

    it('Supports options as 3rd argument with callback as 4th', (done) => {
      nt.make(tracker, folder, { comment: 'test comment' }, (err, torrent) => {
        expect(err).to.be.null;
        expect(torrent?.metadata.comment).to.equal('test comment');
        done();
      });
    });

    it('Supports options as 3rd argument without callback', () => {
      const rs = nt.make(tracker, folder, { comment: 'no cb' });
      expect(rs).to.be.an('object');
    });

    it('Supports files as 3rd argument with callback as 4th', (done) => {
      nt.make(tracker, folder, files, (err, torrent) => {
        expect(err).to.be.null;
        expect(torrent).to.be.an('object');
        done();
      });
    });

    it('Supports string file as 3rd argument', (done) => {
      nt.make(tracker, folder, 'click.jpg', (err, torrent) => {
        expect(err).to.be.null;
        expect(torrent).to.be.an('object');
        done();
      });
    });

    it('Supports undefined file', (done) => {
      nt.make(tracker, folder, undefined, {}, (err, torrent) => {
        expect(err).to.be.null;
        expect(torrent).to.be.an('object');
        done();
      });
    });

    it('Supports omitting callback and options', () => {
      const rs = nt.make(tracker, folder, files);
      expect(rs).to.be.an('object');
    });

    it('Errors on invalid tracker URL', (done) => {
      nt.make('not-a-url', folder, (err) => {
        expect(err).to.be.an('error');
        expect(err?.message).to.contain('Not a URL');
        done();
      });
    });

    it('Errors when files array is empty', (done) => {
      nt.make(tracker, folder, [], (err) => {
        expect(err).to.be.an('error');
        expect(err?.message).to.equal('no files given');
        done();
      });
    });

    it('Errors when announceList is invalid', (done) => {
      nt.make(
        tracker,
        folder,
        files,
        { announceList: 'bad' as unknown as Array<Array<string | Buffer>> },
        (err) => {
          expect(err).to.be.an('error');
          expect(err?.message).to.equal('`announce-list` is not a list');
          done();
        },
      );
    });

    it('Errors when pieceLength is less than 14', (done) => {
      nt.make(tracker, folder, files, { pieceLength: 10 }, (err) => {
        expect(err).to.be.an('error');
        expect(err?.message).to.equal(
          '`opts.pieceLength` must be an integer between 14 and 30',
        );
        done();
      });
    });

    it('Errors when pieceLength is not an integer', (done) => {
      nt.make(
        tracker,
        folder,
        files,
        { pieceLength: 'bad' as unknown as number },
        (err) => {
          expect(err).to.be.an('error');
          expect(err?.message).to.equal(
            '`opts.pieceLength` must be an integer between 14 and 30',
          );
          done();
        },
      );
    });

    it('Errors when pieceLength is greater than 30', (done) => {
      nt.make(tracker, folder, files, { pieceLength: 31 }, (err) => {
        expect(err).to.be.an('error');
        expect(err?.message).to.equal(
          '`opts.pieceLength` must be an integer between 14 and 30',
        );
        done();
      });
    });

    it('Errors when pieceLength is not a whole number', (done) => {
      nt.make(tracker, folder, files, { pieceLength: 14.5 }, (err) => {
        expect(err).to.be.an('error');
        expect(err?.message).to.equal(
          '`opts.pieceLength` must be an integer between 14 and 30',
        );
        done();
      });
    });

    it('Errors when custom name contains invalid characters', (done) => {
      nt.make(tracker, folder, files, { name: '../invalid' }, (err) => {
        expect(err).to.be.an('error');
        expect(err?.message).to.equal('`name` contains invalid characters');
        done();
      });
    });

    it('Supports valid announceList', (done) => {
      const list = [[Buffer.from('http://tracker1.com')]];
      nt.make(
        tracker,
        folder,
        files,
        { announceList: list },
        (err, torrent) => {
          expect(err).to.be.null;
          expect(torrent?.metadata['announce-list']).to.deep.equal(list);
          done();
        },
      );
    });

    it('Supports multimode, custom name, and moreInfo', (done) => {
      const opts = {
        multimode: true,
        name: 'custom-package',
        moreInfo: {
          extraField: 'hello',
          name: 'cannot-override',
        },
      };
      nt.make(tracker, folder, files, opts, (err, torrent) => {
        expect(err).to.be.null;
        expect(torrent?.metadata.info.name).to.equal('custom-package');
        expect(torrent?.metadata.info.extraField).to.equal('hello');
        expect(torrent?.metadata.info.files).to.be.an('array');
        done();
      });
    });

    it('Passes through hasher errors to callback', (done) => {
      nt.make(tracker, '/path/that/does/not/exist', files, (err) => {
        expect(err).to.be.an('error');
        done();
      });
    });
  });

  describe('Stream inputs', () => {
    it('Supports a stream without a directory argument', (done) => {
      const pt = new PassThrough();
      nt.make(tracker, pt, options, (err, torrent) => {
        expect(err).to.be.null;
        expect(torrent?.metadata.info.name).to.equal('stream');
        expect(torrent?.metadata.info.length).to.equal(87582);
        done();
      });
      fs.createReadStream(path.join(folder, 'click.jpg')).pipe(pt);
    });

    it('Names a path-less stream after opts.name when no directory is given', (done) => {
      const pt = new PassThrough();
      const opts = { ...options, name: 'custom', multimode: true };
      nt.make(tracker, pt, opts, (err, torrent) => {
        expect(err).to.be.null;
        expect(torrent?.metadata.info.name).to.equal('custom');
        expect(torrent?.metadata.info.files?.[0].path).to.deep.equal([
          'custom',
        ]);
        done();
      });
      pt.end(Buffer.alloc(100));
    });

    it('Supports StreamEntry arrays without a directory argument', (done) => {
      const entries: nt.StreamEntry[] = [
        {
          stream: fs.createReadStream(path.join(folder, 'click.jpg')),
          path: 'click.jpg',
        },
      ];
      nt.make(tracker, entries, (err, torrent) => {
        expect(err).to.be.null;
        expect(torrent?.metadata.info.name).to.equal('click.jpg');
        done();
      });
    });

    it('Supports null options without a directory argument', (done) => {
      const rs = new PassThrough();
      rs.end(Buffer.alloc(10));
      nt.make(
        tracker,
        rs,
        null as unknown as nt.MakeOptions,
        (err, torrent) => {
          expect(err).to.be.null;
          expect(torrent).to.be.an('object');
          done();
        },
      );
    });

    it('Supports a single ReadStream and infers its length and path', (done) => {
      const rs = fs.createReadStream(path.join(folder, 'click.jpg'));
      const makeStream = nt.make(
        tracker,
        folder,
        rs,
        options,
        (err, torrent) => {
          expect(err).to.be.null;
          expect(torrent?.infoHash()).to.equal(
            '2fff646b166f37f4fd131778123b25a01639e0b3',
          );
          done();
        },
      );
      makeStream.on('ready', () => {
        expect(makeStream.unknownLengths).to.be.false;
        expect(makeStream.files).to.deep.equal([
          { length: 87582, path: ['click.jpg'] },
        ]);
      });
    });

    it('Infers a missing StreamEntry path from its ReadStream', (done) => {
      const entry = {
        stream: fs.createReadStream(path.join(folder, 'click.jpg')),
      } as unknown as nt.StreamEntry;
      nt.make(tracker, folder, entry, (err, torrent) => {
        expect(err).to.be.null;
        expect(torrent?.metadata.info.name).to.equal('click.jpg');
        expect(torrent?.metadata.info.length).to.equal(87582);
        done();
      });
    });

    it('Falls back to the directory name for a path-less StreamEntry', (done) => {
      const pt = new PassThrough();
      const entry = { stream: pt } as unknown as nt.StreamEntry;
      nt.make(tracker, folder, entry, (err, torrent) => {
        expect(err).to.be.null;
        expect(torrent?.metadata.info.name).to.equal('files');
        done();
      });
      pt.end(Buffer.alloc(10));
    });

    it('Infers the length of a ranged ReadStream', (done) => {
      const rs = fs.createReadStream(path.join(folder, 'click.jpg'), {
        start: 10,
        end: 19,
      });
      nt.make(tracker, rs, (err, torrent) => {
        expect(err).to.be.null;
        expect(torrent?.metadata.info.name).to.equal('click.jpg');
        expect(torrent?.metadata.info.length).to.equal(10);
        done();
      });
    });

    it('Supports a PassThrough stream without path and pipes to nt.read', (done) => {
      const pt = new PassThrough();
      fs.createReadStream(path.join(folder, 'click.jpg')).pipe(pt);
      const makeStream = nt.make(
        tracker,
        path.join(folder, 'click.jpg'),
        pt,
        options,
      );
      nt.read(makeStream, (err, torrent) => {
        expect(err).to.be.null;
        expect(torrent?.infoHash()).to.equal(
          '2fff646b166f37f4fd131778123b25a01639e0b3',
        );
        done();
      });
    });

    it('Supports multiple StreamEntry objects with unknown lengths and multi-piece chunks', (done) => {
      const entries: nt.StreamEntry[] = [
        {
          stream: fs.createReadStream(path.join(folder, 'click.jpg')),
          path: 'click.jpg',
        },
        {
          stream: fs.createReadStream(path.join(folder, 'heart.jpg')),
          path: ['heart.jpg'],
        },
      ];
      nt.make(tracker, folder, entries, { pieceLength: 15 }, (err, torrent) => {
        expect(err).to.be.null;
        expect(torrent?.metadata.info.files?.length).to.equal(2);
        done();
      });
    });

    it('Supports StreamEntry with known length (streaming header early)', (done) => {
      const entry: nt.StreamEntry = {
        stream: fs.createReadStream(path.join(folder, 'click.jpg')),
        path: 'click.jpg',
        length: 87582,
      };
      const makeStream = nt.make(tracker, folder, entry, options);
      nt.read(makeStream, (err, torrent) => {
        expect(err).to.be.null;
        expect(torrent?.infoHash()).to.equal(
          '2fff646b166f37f4fd131778123b25a01639e0b3',
        );
        done();
      });
    });

    it('Supports unknown-length stream whose total size is an exact multiple of pieceLength', (done) => {
      const pt = new PassThrough();
      const makeStream = nt.make(tracker, folder, pt, { pieceLength: 14 });
      nt.read(makeStream, (err, torrent) => {
        expect(err).to.be.null;
        expect(torrent?.metadata.info.length).to.equal(32768);
        done();
      });
      pt.end(Buffer.alloc(32768, 'a'));
    });

    it('Writes no pieces for an empty unknown-length stream', (done) => {
      const pt = new PassThrough();
      const makeStream = nt.make(tracker, folder, pt, { pieceLength: 14 });
      nt.read(makeStream, (err, torrent) => {
        if (!torrent) return done(err);
        expect((torrent.metadata.info.pieces as Buffer).length).to.equal(0);
        done();
      });
      pt.end();
    });

    it('Handles errors emitted by input stream', (done) => {
      const pt = new PassThrough();
      nt.make(tracker, folder, pt, (err) => {
        expect(err).to.be.an('error');
        expect(err?.message).to.equal('stream boom');
        done();
      });
      setImmediate(() => {
        pt.emit('error', new Error('stream boom'));
      });
    });

    it('Errors when StreamEntry attempts path traversal with unknown length', (done) => {
      const entry = {
        stream: new PassThrough(),
        path: ['..', 'secret.txt'],
      };
      nt.make(tracker, folder, entry, (err) => {
        expect(err).to.be.an('error');
        expect(err?.message).to.contain('Path traversal detected');
        done();
      });
    });

    it('Errors when StreamEntry attempts path traversal with known length', (done) => {
      const entry = {
        stream: new PassThrough(),
        path: ['..', 'secret.txt'],
        length: 10,
      };
      nt.make(tracker, folder, entry, (err) => {
        expect(err).to.be.an('error');
        expect(err?.message).to.contain('Path traversal detected');
        done();
      });
    });

    it('Uses multi file mode for a single nested stream path', (done) => {
      const pt = new PassThrough();
      nt.make(
        tracker,
        folder,
        { stream: pt, path: ['nested', 'only.bin'] },
        (err, torrent) => {
          expect(err).to.be.null;
          expect(torrent?.metadata.info.files?.length).to.equal(1);
          expect(torrent?.metadata.info.name).to.equal('files');
          done();
        },
      );
      pt.end(Buffer.alloc(10, 11));
    });

    it('Keeps list order when mixing known-length streams and paths', (done) => {
      const entry: nt.StreamEntry = {
        stream: fs.createReadStream(path.join(folder, 'heart.jpg')),
        path: 'aaa.bin',
      };
      const makeStream = nt.make(tracker, folder, ['click.jpg', entry]);
      nt.read(makeStream, (err, torrent) => {
        expect(err).to.be.null;
        expect(
          torrent?.metadata.info.files?.map((file) => file.path),
        ).to.deep.equal([['click.jpg'], ['aaa.bin']]);
        done();
      });
    });

    it('Expands directories in place before unknown-length streams', (done) => {
      const pt = new PassThrough();
      const makeStream = nt.make(
        tracker,
        folder,
        ['.', { stream: pt, path: 'later.bin' }],
        { pieceLength: 14 },
      );
      nt.read(makeStream, (err, torrent) => {
        expect(err).to.be.null;
        expect(
          torrent?.metadata.info.files?.map((file) => file.path),
        ).to.deep.equal([['click.jpg'], ['heart.jpg'], ['later.bin']]);
        done();
      });
      pt.end(Buffer.alloc(100, 3));
    });

    it('Hashes unknown-length streams before following files', (done) => {
      const pt = new PassThrough();
      const makeStream = nt.make(
        tracker,
        folder,
        [{ stream: pt, path: 'first.bin' }, 'click.jpg'],
        { pieceLength: 14 },
      );
      nt.read(makeStream, (err, torrent) => {
        expect(err).to.be.null;
        expect(
          torrent?.metadata.info.files?.map((file) => file.path),
        ).to.deep.equal([['first.bin'], ['click.jpg']]);
        done();
      });
      pt.end(Buffer.alloc(100, 4));
    });

    it('Suffixes unnamed streams that collide with file paths', (done) => {
      const entry = fs.createReadStream(path.join(folder, 'heart.jpg'));
      nt.make(tracker, folder, ['heart.jpg', entry], (err, torrent) => {
        expect(err).to.be.null;
        expect(
          torrent?.metadata.info.files?.map((file) => file.path),
        ).to.deep.equal([['heart.jpg'], ['heart.jpg-1']]);
        done();
      });
    });

    it('Errors when a stream path extends a file path', (done) => {
      const mixed = [
        'click.jpg',
        { stream: new PassThrough(), path: ['click.jpg', 'nested'] },
      ];
      nt.make(tracker, folder, mixed, (err) => {
        expect(err).to.be.an('error');
        expect(err?.message).to.equal('Path conflict: click.jpg');
        done();
      });
    });

    it('Errors on path conflict even with sibling sorting before slash', (done) => {
      const mixed = [
        { stream: new PassThrough(), path: 'foo' },
        { stream: new PassThrough(), path: 'foo.txt' },
        { stream: new PassThrough(), path: ['foo', 'bar'] },
      ];
      nt.make(tracker, folder, mixed, (err) => {
        expect(err).to.be.an('error');
        expect(err?.message).to.equal('Path conflict: foo');
        done();
      });
    });

    it('Errors when directory expansion duplicates a path', (done) => {
      const mixed = ['.', 'click.jpg', new PassThrough()];
      nt.make(tracker, folder, mixed, (err) => {
        expect(err).to.be.an('error');
        expect(err?.message).to.equal('Duplicate path: click.jpg');
        done();
      });
    });

    it('Errors on file entries in mixed lists', (done) => {
      const mixed = [
        'click.jpg',
        new PassThrough(),
        { path: ['x'], length: 1 },
      ] as unknown as nt.MakeFiles;
      nt.make(tracker, folder, mixed, (err) => {
        expect(err).to.be.an('error');
        expect(err?.message).to.equal(
          'Mixed lists can only contain file paths and streams',
        );
        done();
      });
    });

    it('Errors when a stream path duplicates a file path', (done) => {
      const mixed = [
        { stream: new PassThrough(), path: 'click.jpg' },
        'click.jpg',
      ];
      nt.make(tracker, folder, mixed, (err) => {
        expect(err).to.be.an('error');
        expect(err?.message).to.equal('Duplicate path: click.jpg');
        done();
      });
    });

    it('Errors when a mixed file path traverses', (done) => {
      nt.make(tracker, folder, ['../secret', new PassThrough()], (err) => {
        expect(err).to.be.an('error');
        expect(err?.message).to.contain('Path traversal detected');
        done();
      });
    });

    it('Errors when a mixed stream path traverses', (done) => {
      const mixed = [
        { stream: new PassThrough(), path: ['..', 'secret.txt'] },
        'click.jpg',
      ];
      nt.make(tracker, folder, mixed, (err) => {
        expect(err).to.be.an('error');
        expect(err?.message).to.contain('Path traversal detected');
        done();
      });
    });

    it('Errors when a mixed stream length is invalid', (done) => {
      const mixed = [
        { stream: new PassThrough(), path: 'bad.bin', length: -1 },
        'click.jpg',
      ];
      nt.make(tracker, folder, mixed, (err) => {
        expect(err).to.be.an('error');
        expect(err?.message).to.contain('Invalid stream length');
        done();
      });
    });

    it('Names unnamed mixed streams after the directory', (done) => {
      const pt = new PassThrough();
      const makeStream = nt.make(tracker, folder, ['.', pt], {
        pieceLength: 14,
      });
      nt.read(makeStream, (err, torrent) => {
        expect(err).to.be.null;
        expect(
          torrent?.metadata.info.files?.map((file) => file.path),
        ).to.deep.equal([['click.jpg'], ['heart.jpg'], ['files']]);
        done();
      });
      pt.end(Buffer.alloc(10, 5));
    });

    it('Infers names for unnamed mixed stream entries', (done) => {
      const pt = new PassThrough();
      const makeStream = nt.make(
        tracker,
        folder,
        ['click.jpg', { stream: pt, path: ['nested', 'stream.bin'] }],
        { pieceLength: 14 },
      );
      nt.read(makeStream, (err, torrent) => {
        expect(err).to.be.null;
        expect(
          torrent?.metadata.info.files?.map((file) => file.path),
        ).to.deep.equal([['click.jpg'], ['nested', 'stream.bin']]);
        done();
      });
      pt.end(Buffer.alloc(10, 6));
    });

    it('Names mixed stream entries without a path', (done) => {
      const pt = new PassThrough();
      const makeStream = nt.make(
        tracker,
        folder,
        ['heart.jpg', { stream: pt }],
        { pieceLength: 14 },
      );
      nt.read(makeStream, (err, torrent) => {
        expect(err).to.be.null;
        expect(
          torrent?.metadata.info.files?.map((file) => file.path),
        ).to.deep.equal([['heart.jpg'], ['files']]);
        done();
      });
      pt.end(Buffer.alloc(10, 10));
    });

    it('Validates known lengths in mixed lists', (done) => {
      const unknown = new PassThrough();
      const short = new PassThrough();
      const mixed = [
        { stream: unknown, path: 'unknown.bin' },
        { stream: short, path: 'short.bin', length: 10 },
        'click.jpg',
      ];
      nt.make(tracker, folder, mixed, (err) => {
        expect(err).to.be.an('error');
        expect(err?.message).to.contain('Stream length mismatch');
        done();
      });
      unknown.end(Buffer.alloc(1, 7));
      short.end(Buffer.alloc(5, 8));
    });

    it('Mixes paths and streams without a directory', (done) => {
      const relative = path.relative(
        process.cwd(),
        path.join(folder, 'heart.jpg'),
      );
      const pt = new PassThrough();
      nt.make(
        tracker,
        '',
        [relative, { stream: pt, path: 'stream.bin' }],
        (err, torrent) => {
          expect(err).to.be.null;
          expect(torrent?.metadata.info.files?.length).to.equal(2);
          expect(torrent?.metadata.info.name).to.equal('stream');
          done();
        },
      );
      pt.end(Buffer.alloc(10, 9));
    });

    it('Errors when a stream length is negative', (done) => {
      const entry = {
        stream: new PassThrough(),
        path: 'invalid.txt',
        length: -1,
      };
      nt.make(tracker, folder, entry, (err) => {
        expect(err).to.be.an('error');
        expect(err?.message).to.contain('Invalid stream length');
        done();
      });
    });

    it('Errors when a stream length is not an integer', (done) => {
      const entry = {
        stream: new PassThrough(),
        path: 'invalid.txt',
        length: 1.5,
      };
      nt.make(tracker, folder, entry, (err) => {
        expect(err).to.be.an('error');
        expect(err?.message).to.contain('Invalid stream length');
        done();
      });
    });

    it('Errors when a known-length stream is shorter than declared', (done) => {
      const pt = new PassThrough();
      const entry = { stream: pt, path: 'short.txt', length: 100 };
      nt.make(tracker, folder, entry, {}, (err) => {
        expect(err).to.be.an('error');
        expect(err?.message).to.contain('Stream length mismatch');
        done();
      });
      pt.end(Buffer.alloc(10));
    });

    it('Errors when a known-length stream is longer than declared', (done) => {
      const pt = new PassThrough();
      const entry = { stream: pt, path: 'long.txt', length: 10 };
      nt.make(tracker, folder, entry, {}, (err) => {
        expect(err).to.be.an('error');
        expect(err?.message).to.contain('Stream length mismatch');
        done();
      });
      pt.end(Buffer.alloc(20));
    });

    it('Gives multiple unnamed streams unique paths', (done) => {
      const first = new PassThrough();
      const second = new PassThrough();
      nt.make(tracker, folder, [first, second], {}, (err, torrent) => {
        expect(err).to.be.null;
        expect(
          torrent?.metadata.info.files?.map((file) => file.path),
        ).to.deep.equal([['files'], ['files-1']]);
        done();
      });
      first.end(Buffer.alloc(10));
      second.end(Buffer.alloc(10));
    });

    it('Errors when stream paths are duplicated', (done) => {
      const entries: nt.StreamEntry[] = [
        { stream: new PassThrough(), path: 'same.txt' },
        { stream: new PassThrough(), path: 'same.txt' },
      ];
      nt.make(tracker, folder, entries, (err) => {
        expect(err).to.be.an('error');
        expect(err?.message).to.equal('Duplicate path: same.txt');
        done();
      });
    });
  });

  describe('Piece counts', () => {
    let dir: string;

    before(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nt-pieces-'));
    });

    after(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const makePieces = async (
      files: string[],
      options?: nt.MakeOptions,
    ): Promise<Buffer> => {
      const torrent = await nt.read(nt.make(tracker, dir, files, options));
      return torrent.metadata.info.pieces as Buffer;
    };

    it('Writes one piece when the size equals the default pieceLength', async () => {
      fs.writeFileSync(path.join(dir, 'exact.bin'), Buffer.alloc(262144, 1));
      const pieces = await makePieces(['exact.bin']);
      expect(pieces.length).to.equal(20);
    });

    it('Writes a whole piece when the total size divides evenly', async () => {
      fs.writeFileSync(path.join(dir, 'a.bin'), Buffer.alloc(32768, 1));
      fs.writeFileSync(path.join(dir, 'b.bin'), Buffer.alloc(32768, 2));
      const pieces = await makePieces(['a.bin', 'b.bin'], { pieceLength: 14 });
      expect(pieces.length).to.equal(80);
    });

    it('Writes no pieces for a zero-byte torrent', async () => {
      fs.writeFileSync(path.join(dir, 'empty.bin'), Buffer.alloc(0));
      expect(
        (await makePieces(['empty.bin'], { pieceLength: 14 })).length,
      ).to.equal(0);
    });

    it('Writes no pieces when every file is empty', async () => {
      fs.writeFileSync(path.join(dir, 'e1.bin'), Buffer.alloc(0));
      fs.writeFileSync(path.join(dir, 'e2.bin'), Buffer.alloc(0));
      expect(
        (await makePieces(['e1.bin', 'e2.bin'], { pieceLength: 14 })).length,
      ).to.equal(0);
    });

    it('Errors when a directory has no files', (done) => {
      fs.mkdirSync(path.join(dir, 'empty-dir'));
      nt.make(tracker, dir, ['empty-dir'], (err) => {
        expect(err).to.be.an('error');
        expect(err?.message).to.equal('no files found');
        done();
      });
    });

    it('Forwards makeWrite output errors', (done) => {
      const output = path.join(dir, 'missing', 'out.torrent');
      const hasher = nt.makeWrite(output, tracker, folder, ['click.jpg']);
      hasher.on('error', (err) => {
        expect(err.message).to.contain('ENOENT');
        done();
      });
    });

    it('Calls the callback once when an error follows completion', (done) => {
      let calls = 0;
      const hasher = nt.make(tracker, folder, ['click.jpg'], (err) => {
        calls++;
        expect(err).to.be.null;
        hasher.emit('error', new Error('late'));
        setImmediate(() => {
          expect(calls).to.equal(1);
          done();
        });
      });
    });

    it('Emits piece hashes in order when pieces finish out of order', (done) => {
      const buf0 = Buffer.alloc(16384, 1);
      const buf1 = Buffer.alloc(16384, 2);
      const s0 = new PassThrough();
      const s1 = new PassThrough();
      const hashedOrder: number[] = [];

      const hasher = nt.make(
        tracker,
        [
          { stream: s0, path: 'a.bin', length: buf0.length },
          { stream: s1, path: 'b.bin', length: buf1.length },
        ],
        { pieceLength: 14 },
      );

      hasher.on('hash', (index: number) => {
        hashedOrder.push(index);
        if (index === 1) {
          s0.end(buf0);
        }
      });

      hasher.on('ready', () => {
        s1.end(buf1);
      });

      const expectedPieces = Buffer.concat([
        crypto.createHash('sha1').update(buf0).digest(),
        crypto.createHash('sha1').update(buf1).digest(),
      ]);

      nt.read(hasher, (err, torrent) => {
        expect(err).to.be.null;
        expect(hashedOrder).to.deep.equal([1, 0]);
        expect(torrent?.metadata.info.pieces).to.deep.equal(expectedPieces);
        done();
      });
    });

    it('Streams a valid torrent when pieces hash before ready', (done) => {
      const origStat = fs.promises.stat;
      let releaseSlowStat: (() => void) | null = null;
      fs.promises.stat = (async (p: fs.PathLike) => {
        if (String(p).endsWith('heart.jpg')) {
          await new Promise<void>((resolve) => {
            releaseSlowStat = resolve;
          });
        }
        return origStat(p);
      }) as unknown as typeof fs.promises.stat;

      const hasher = nt.make(tracker, folder, ['click.jpg', 'heart.jpg'], {
        pieceLength: 14,
      });
      hasher.on('hash', () => {
        if (releaseSlowStat) {
          releaseSlowStat();
          releaseSlowStat = null;
        }
      });

      nt.read(hasher, (err, torrent) => {
        fs.promises.stat = origStat;
        expect(err).to.be.null;
        expect(torrent?.metadata.info.files?.length).to.equal(2);
        done();
      });
    });

    it('Excludes output file when makeWrite writes inside source directory', (done) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nt-self-out-'));
      fs.writeFileSync(path.join(tmpDir, 'a.txt'), 'hello world');
      const outPath = path.join(tmpDir, 'out.torrent.tmp');
      nt.makeWrite(outPath, tracker, tmpDir, '.', (err, torrent) => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        expect(err).to.be.null;
        expect(torrent?.metadata.info.files).to.be.undefined;
        expect(torrent?.metadata.info.length).to.equal(11);
        done();
      });
    });
  });

  describe('Promises', () => {
    it('Resolves to a Torrent when awaited and supports finally()', async () => {
      const hasher = nt.make(tracker, folder, ['click.jpg']);
      let finalized = false;
      const torrent = await hasher.finally(() => {
        finalized = true;
      });
      expect(finalized).to.be.true;
      expect(torrent).to.be.an('object');
      expect(await hasher).to.equal(torrent);
    });

    it('Rejects via catch() on error', async () => {
      const errMsg = await nt
        .make('not-a-url', folder, ['click.jpg'])
        .catch((e) => (e as Error).message);
      expect(errMsg).to.contain('Not a URL');
    });

    it('Resolves and rejects when awaited after already settling', async () => {
      const resolved = nt.make(tracker, folder, ['click.jpg']);
      await new Promise<void>((r) => {
        resolved.on('end', () => r());
      });
      const torrent = await resolved;
      expect(torrent.infoHash()).to.be.a('string');

      const rejected = nt.make('not-a-url', folder, ['click.jpg']);
      await new Promise<void>((r) => {
        rejected.on('error', () => r());
      });
      let caught: Error | null = null;
      try {
        await rejected;
      } catch (e) {
        caught = e as Error;
      }
      expect(caught?.message).to.contain('Not a URL');
    });

    it('Supports awaiting hashCheck on success and error', async () => {
      const torrent = await nt.make(tracker, folder, ['click.jpg']);
      await torrent.hashCheck(folder);

      let caught: Error | null = null;
      try {
        await torrent.hashCheck(path.join(folder, 'does-not-exist'));
      } catch (e) {
        caught = e as Error;
      }
      expect(caught).to.be.an('error');
    });
  });
});
