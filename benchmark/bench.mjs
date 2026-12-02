import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { withCodSpeed } from '@codspeed/tinybench-plugin';
import { Bench } from 'tinybench';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const TRACKER = 'http://tracker.example.com/announce';

const parseArgs = (argv) => {
  const codspeed = argv.includes('--codspeed');
  const opts = {
    codspeed,
    runs: codspeed ? 3 : 7,
    maxFiles: 50,
    smallFiles: codspeed ? 500 : 3000,
    largeMb: codspeed ? 16 : 128,
    mixedFiles: codspeed ? 50 : 200,
    mixedStreamMb: codspeed ? 2 : 4,
    commits: null,
    target: null,
    fixtures: null,
    json: false,
  };

  for (const arg of argv) {
    if (arg.startsWith('--runs=')) {
      opts.runs = Math.max(1, Number.parseInt(arg.slice('--runs='.length), 10));
    } else if (arg.startsWith('--max-files=')) {
      opts.maxFiles = Math.max(
        1,
        Number.parseInt(arg.slice('--max-files='.length), 10),
      );
    } else if (arg.startsWith('--small-files=')) {
      opts.smallFiles = Math.max(
        10,
        Number.parseInt(arg.slice('--small-files='.length), 10),
      );
    } else if (arg.startsWith('--large-mb=')) {
      opts.largeMb = Math.max(
        4,
        Number.parseInt(arg.slice('--large-mb='.length), 10),
      );
    } else if (arg.startsWith('--commits=')) {
      opts.commits = arg.slice('--commits='.length);
    } else if (arg.startsWith('--target=')) {
      opts.target = arg.slice('--target='.length);
    } else if (arg.startsWith('--fixtures=')) {
      opts.fixtures = arg.slice('--fixtures='.length);
    } else if (arg === '--json') {
      opts.json = true;
    }
  }

  return opts;
};

const createFixtures = (opts) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nt-bench-'));
  const smallDir = path.join(root, 'small');
  const largeDir = path.join(root, 'large');
  const mixedDir = path.join(root, 'mixed');

  // Many small files across nested directories (4 KB each).
  const smallBuf = Buffer.alloc(4096, 0x61);
  for (let i = 0; i < opts.smallFiles; i++) {
    const sub = path.join(
      smallDir,
      `pkg-${String(i % 20).padStart(2, '0')}`,
      `mod-${String(Math.floor(i / 20) % 5).padStart(2, '0')}`,
    );
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(
      path.join(sub, `file-${String(i).padStart(5, '0')}.bin`),
      smallBuf,
    );
  }

  // Large files totaling largeMb MB.
  fs.mkdirSync(largeDir, { recursive: true });
  const fileCount = opts.codspeed ? 4 : 8;
  const mbPerFile = Math.max(1, Math.floor(opts.largeMb / fileCount));
  const chunk = Buffer.alloc(1024 * 1024, 0x42);
  for (let i = 0; i < fileCount; i++) {
    const fd = fs.openSync(path.join(largeDir, `large-${i}.bin`), 'w');
    for (let m = 0; m < mbPerFile; m++) {
      fs.writeSync(fd, chunk);
    }
    fs.closeSync(fd);
  }

  // Mixed directory: 2 subdirs of mixedFiles x 8 KB files.
  const midBuf = Buffer.alloc(8192, 0x63);
  for (const dirName of ['dir-a', 'dir-b']) {
    const sub = path.join(mixedDir, dirName);
    fs.mkdirSync(sub, { recursive: true });
    for (let i = 0; i < opts.mixedFiles; i++) {
      fs.writeFileSync(
        path.join(sub, `item-${String(i).padStart(3, '0')}.bin`),
        midBuf,
      );
    }
  }

  return root;
};

const runMake = (nt, dir, files, opts) =>
  new Promise((resolve, reject) => {
    const t0 = performance.now();
    const cb = (err, torrent) => {
      if (err) return reject(err);
      resolve({
        ms: performance.now() - t0,
        bytes: hasher.totalSize,
        infoHash: torrent.infoHash(),
      });
    };
    const makeOpts = { maxFiles: opts.maxFiles, pieceLength: 18 };
    const hasher = files
      ? nt.make(TRACKER, dir, files, makeOpts, cb)
      : nt.make(TRACKER, dir, makeOpts, cb);
  });

const createMixedRunner = (nt, mixedDir, opts) => {
  const streamBuf = Buffer.alloc(opts.mixedStreamMb * 1024 * 1024, 0x7a);
  const tailBuf = Buffer.alloc(512 * 1024, 0x7b);
  return () => {
    const s1 = new PassThrough();
    const s2 = new PassThrough();
    const tail = new PassThrough();
    const inputs = [
      'dir-a',
      'dir-b',
      { stream: s1, path: 'known-1.bin', length: streamBuf.length },
      { stream: s2, path: 'known-2.bin', length: streamBuf.length },
      { stream: tail, path: 'unknown-tail.bin' },
    ];
    const promise = runMake(nt, mixedDir, inputs, opts);
    setImmediate(() => {
      s1.end(streamBuf);
      s2.end(streamBuf);
      tail.end(tailBuf);
    });
    return promise;
  };
};

const median = (values) => {
  const sorted = Array.from(values).sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
};

const measureScenario = async (fn, runs) => {
  // Warmup run to populate OS page cache and JIT.
  await fn();
  const times = [];
  let bytes = 0;
  for (let i = 0; i < runs; i++) {
    const res = await fn();
    times.push(res.ms);
    bytes = res.bytes;
  }
  const med = median(times);
  const mbps = bytes / (1024 * 1024) / (med / 1000);
  return { ms: med, bytes, mbps };
};

const runCodSpeed = async (targetDir, fixturesDir, opts) => {
  const nt = require(path.resolve(targetDir));
  const smallDir = path.join(fixturesDir, 'small');
  const largeDir = path.join(fixturesDir, 'large');
  const mixedDir = path.join(fixturesDir, 'mixed');
  const runMixed = createMixedRunner(nt, mixedDir, opts);

  const bench = withCodSpeed(
    new Bench({ iterations: opts.runs, warmupIterations: 1, time: 0 }),
  );

  bench
    .add(`make: small files (${opts.smallFiles} x 4 KB)`, async () => {
      await runMake(nt, smallDir, null, opts);
    })
    .add(`make: large files (${opts.largeMb} MB)`, async () => {
      await runMake(nt, largeDir, null, opts);
    })
    .add('make: mixed dirs and streams', async () => {
      await runMixed();
    });

  await bench.run();
  console.table(bench.table());
};

const runBenchOnTarget = async (targetDir, fixturesDir, opts) => {
  const nt = require(path.resolve(targetDir));
  const smallDir = path.join(fixturesDir, 'small');
  const largeDir = path.join(fixturesDir, 'large');
  const mixedDir = path.join(fixturesDir, 'mixed');
  const runMixed = createMixedRunner(nt, mixedDir, opts);

  const small = await measureScenario(
    () => runMake(nt, smallDir, null, opts),
    opts.runs,
  );
  const large = await measureScenario(
    () => runMake(nt, largeDir, null, opts),
    opts.runs,
  );
  const mixed = await measureScenario(runMixed, opts.runs);

  return { small, large, mixed };
};

const formatDelta = (baseMs, ms) => {
  const pct = ((baseMs - ms) / baseMs) * 100;
  const sign = pct >= 0 ? '+' : '';
  return `${sign}${pct.toFixed(1)}%`;
};

const resolveCommits = (repoDir, spec) => {
  if (spec.includes('..')) {
    const baseRef = spec.split('..')[0];
    const baseSha = execFileSync('git', ['rev-parse', baseRef], {
      cwd: repoDir,
      encoding: 'utf8',
    }).trim();
    const rangeShas = execFileSync('git', ['rev-list', '--reverse', spec], {
      cwd: repoDir,
      encoding: 'utf8',
    })
      .trim()
      .split('\n')
      .filter(Boolean);
    return [baseSha, ...rangeShas];
  }
  return spec.split(',').map((ref) =>
    execFileSync('git', ['rev-parse', ref.trim()], {
      cwd: repoDir,
      encoding: 'utf8',
    }).trim(),
  );
};

const runCommitComparison = (repoDir, opts) => {
  const commits = resolveCommits(repoDir, opts.commits);
  const fixturesDir = createFixtures(opts);
  const worktreeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nt-bench-wt-'));
  const nmCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nt-bench-nm-'));
  const wtNm = path.join(worktreeDir, 'node_modules');
  const results = [];
  let activeLockHash = null;

  try {
    execFileSync(
      'git',
      ['worktree', 'add', '--detach', worktreeDir, commits[0]],
      { cwd: repoDir, stdio: 'pipe' },
    );

    for (const sha of commits) {
      const shortSha = sha.slice(0, 7);
      const subject = execFileSync('git', ['log', '-1', '--format=%s', sha], {
        cwd: repoDir,
        encoding: 'utf8',
      }).trim();

      process.stderr.write(`▶ Benchmarking ${shortSha} ${subject}...\n`);
      execFileSync('git', ['checkout', '--force', '--detach', sha], {
        cwd: worktreeDir,
        stdio: 'pipe',
      });

      const lockHash = crypto
        .createHash('sha1')
        .update(fs.readFileSync(path.join(worktreeDir, 'package-lock.json')))
        .digest('hex')
        .slice(0, 12);

      if (activeLockHash !== lockHash) {
        if (activeLockHash && fs.existsSync(wtNm)) {
          fs.renameSync(wtNm, path.join(nmCacheDir, activeLockHash));
        }
        const cachedNm = path.join(nmCacheDir, lockHash);
        if (fs.existsSync(cachedNm)) {
          fs.renameSync(cachedNm, wtNm);
        } else {
          process.stderr.write(
            `  Installing dependencies (lock ${lockHash})...\n`,
          );
          execFileSync(
            'npm',
            ['ci', '--prefer-offline', '--no-audit', '--no-fund'],
            { cwd: worktreeDir, stdio: 'pipe' },
          );
        }
        activeLockHash = lockHash;
      }

      execFileSync('npm', ['run', 'build'], {
        cwd: worktreeDir,
        stdio: 'pipe',
      });

      const out = execFileSync(
        process.execPath,
        [
          __filename,
          `--target=${worktreeDir}`,
          `--fixtures=${fixturesDir}`,
          `--runs=${opts.runs}`,
          `--max-files=${opts.maxFiles}`,
          '--json',
        ],
        { cwd: repoDir, encoding: 'utf8' },
      );

      results.push({ sha: shortSha, subject, ...JSON.parse(out) });
    }
  } finally {
    try {
      execFileSync('git', ['worktree', 'remove', '--force', worktreeDir], {
        cwd: repoDir,
        stdio: 'pipe',
      });
    } catch {
      fs.rmSync(worktreeDir, { recursive: true, force: true });
    }
    fs.rmSync(fixturesDir, { recursive: true, force: true });
    fs.rmSync(nmCacheDir, { recursive: true, force: true });
  }

  const base = results[0];
  console.log(
    `\nBenchmark (${opts.smallFiles} small files, ${opts.largeMb} MB large, mixed, median of ${opts.runs} runs, maxFiles=${opts.maxFiles}):\n`,
  );
  console.log(
    '| Commit | Small (ms) | vs base | Large (ms / MB/s) | vs base | Mixed (ms) | vs base | Subject |',
  );
  console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const r of results) {
    const sDelta = r === base ? 'base' : formatDelta(base.small.ms, r.small.ms);
    const lDelta = r === base ? 'base' : formatDelta(base.large.ms, r.large.ms);
    const mDelta = r === base ? 'base' : formatDelta(base.mixed.ms, r.mixed.ms);
    console.log(
      `| ${r.sha} | ${r.small.ms.toFixed(1)} | ${sDelta} | ${r.large.ms.toFixed(1)} (${r.large.mbps.toFixed(0)} MB/s) | ${lDelta} | ${r.mixed.ms.toFixed(1)} | ${mDelta} | ${r.subject} |`,
    );
  }
};

const main = async () => {
  const opts = parseArgs(process.argv.slice(2));
  const repoDir = path.resolve(__dirname, '..');

  if (opts.commits) {
    runCommitComparison(repoDir, opts);
    return;
  }

  const ownsFixtures = !opts.fixtures;
  const fixturesDir = opts.fixtures || createFixtures(opts);
  const targetDir = opts.target || repoDir;

  try {
    if (opts.codspeed) {
      await runCodSpeed(targetDir, fixturesDir, opts);
      return;
    }

    const res = await runBenchOnTarget(targetDir, fixturesDir, opts);
    if (opts.json) {
      console.log(JSON.stringify(res));
      return;
    }
    console.log(
      `Benchmark (median of ${opts.runs} runs, maxFiles=${opts.maxFiles}):`,
    );
    console.log(
      `  small (${opts.smallFiles} x 4 KB): ${res.small.ms.toFixed(1)} ms (${res.small.mbps.toFixed(1)} MB/s)`,
    );
    console.log(
      `  large (${opts.largeMb} MB):       ${res.large.ms.toFixed(1)} ms (${res.large.mbps.toFixed(1)} MB/s)`,
    );
    console.log(
      `  mixed (dirs + streams): ${res.mixed.ms.toFixed(1)} ms (${res.mixed.mbps.toFixed(1)} MB/s)`,
    );
  } finally {
    if (ownsFixtures) {
      fs.rmSync(fixturesDir, { recursive: true, force: true });
    }
  }
};

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
