const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const nt = require('..');

const parseArgs = (argv) => {
  let dir = null;
  let output = null;
  let bars = 10;
  let maxFiles = 10;
  let pieceLength = 18; // 256 KB

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--bars=')) {
      bars = Math.max(1, Number.parseInt(arg.slice('--bars='.length), 10));
    } else if (arg.startsWith('--max-files=')) {
      maxFiles = Math.max(
        1,
        Number.parseInt(arg.slice('--max-files='.length), 10),
      );
    } else if (arg.startsWith('--piece-length=')) {
      pieceLength = Number.parseInt(arg.slice('--piece-length='.length), 10);
    } else if (arg.startsWith('--output=')) {
      output = arg.slice('--output='.length);
    } else if (arg.startsWith('-o=')) {
      output = arg.slice('-o='.length);
    } else if ((arg === '--output' || arg === '-o') && argv[i + 1]) {
      output = argv[++i];
    } else if (!arg.startsWith('-')) {
      dir = arg;
    }
  }

  return { dir, output, bars, maxFiles, pieceLength };
};

const formatBytes = (bytes) => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
};

const BAR_WIDTH = 22;

const renderBar = (ratio, width = BAR_WIDTH) => {
  const clamped = Math.max(0, Math.min(1, ratio));
  const filled = Math.round(clamped * width);
  return `${'█'.repeat(filled)}${'░'.repeat(width - filled)}`;
};

const truncate = (text, maxLen) => {
  if (text.length <= maxLen) return text.padEnd(maxLen, ' ');
  return `...${text.slice(text.length - (maxLen - 3))}`;
};

const fitLine = (line) => {
  const maxWidth = (process.stdout.columns || 80) - 1;
  if (line.length <= maxWidth) return line;
  return `${line.slice(0, Math.max(0, maxWidth - 3))}...`;
};

/**
 * Generates a temporary directory with sample files when no directory argument
 * is provided so the example can be run out of the box.
 */
const createDemoDir = () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nt-parallel-demo-'));
  const fileCount = 24;
  const chunk = Buffer.alloc(64 * 1024, 0xab);

  for (let i = 0; i < fileCount; i++) {
    const sub = i % 3 === 0 ? 'assets' : i % 3 === 1 ? 'media' : 'data';
    const subDir = path.join(tmpDir, sub);
    fs.mkdirSync(subDir, { recursive: true });
    const filePath = path.join(
      subDir,
      `file-${String(i + 1).padStart(2, '0')}.bin`,
    );
    // Vary file sizes between 512 KB and 3 MB so bars finish at different times.
    const chunks = 8 + ((i * 7) % 40);
    const fd = fs.openSync(filePath, 'w');
    for (let c = 0; c < chunks; c++) {
      fs.writeSync(fd, chunk);
    }
    fs.closeSync(fd);
  }

  return tmpDir;
};

const run = () => {
  const config = parseArgs(process.argv.slice(2));
  const isDemo = config.dir === null;
  const targetDir = config.dir ? path.resolve(config.dir) : createDemoDir();
  const startedAt = Date.now();
  const isTTY = Boolean(process.stdout.isTTY);

  const fileMap = new Map();
  const pieceToFiles = new Map();
  const slots = Array.from({ length: config.bars }, () => null);

  let scanDone = false;
  let hashingStarted = false;
  let foundFiles = 0;
  let pendingStats = 0;
  let lastStatFile = '';
  let totalFiles = 0;
  let completedFiles = 0;
  let overallPercent = 0;
  let currentSpeed = 0;
  let pieceSize = 1 << config.pieceLength;
  let renderedLines = 0;
  let syncedTasks = 0;
  const baseDir = path.resolve(targetDir);

  const assignSlot = (state) => {
    if (slots.includes(state)) return;
    // Prefer an empty slot, then a completed slot to keep active bars visible.
    const emptyIdx = slots.indexOf(null);
    if (emptyIdx !== -1) {
      slots[emptyIdx] = state;
      return;
    }
    const doneIdx = slots.findIndex((s) => s?.status === 'done');
    if (doneIdx !== -1) {
      slots[doneIdx] = state;
    }
  };

  const render = () => {
    if (!isTTY) return;
    const scanLine = () => {
      const totalKnown = foundFiles + pendingStats;
      const pct =
        totalKnown === 0 ? 0 : Math.round((foundFiles / totalKnown) * 100);
      const label = lastStatFile ? `  ${lastStatFile}` : '';
      return `▶ Scanning... ${foundFiles.toLocaleString()} / ${totalKnown.toLocaleString()} (${pct}%)${label}`;
    };

    if (!hashingStarted && !scanDone) {
      process.stdout.write(`\r\x1b[2K${fitLine(scanLine())}`);
      return;
    }

    const lines = [];
    if (!scanDone) {
      lines.push(scanLine());
    }
    const totalBar = renderBar(overallPercent / 100, BAR_WIDTH);
    const speedStr = `${formatBytes(currentSpeed)}/s`;
    const header = truncate(
      `Hashing ${completedFiles.toLocaleString()}/${totalFiles.toLocaleString()} files`,
      30,
    );
    lines.push(
      `▶ ${header}  [${totalBar}] ${overallPercent.toFixed(1).padStart(5)}%  ${speedStr}`,
    );

    for (const slot of slots) {
      if (!slot) {
        lines.push(
          `  · ${truncate('(idle)', 28)}  [${renderBar(0, BAR_WIDTH)}]   0%`,
        );
        continue;
      }
      const icon = slot.status === 'done' ? '✔' : '●';
      const ratio = slot.length === 0 ? 1 : slot.hashed / slot.length;
      const pct = `${Math.round(Math.min(1, ratio) * 100)
        .toString()
        .padStart(3)}%`;
      lines.push(
        `  ${icon} ${truncate(slot.label, 28)}  [${renderBar(ratio, BAR_WIDTH)}] ${pct}  ${formatBytes(slot.length).padStart(8)}`,
      );
    }

    if (renderedLines > 0) {
      process.stdout.write(`\x1b[${renderedLines}A`);
    }
    for (const line of lines) {
      process.stdout.write(`\r\x1b[2K${fitLine(line)}\n`);
    }
    for (let i = lines.length; i < renderedLines; i++) {
      process.stdout.write('\r\x1b[2K\n');
    }
    if (lines.length < renderedLines) {
      process.stdout.write(`\x1b[${renderedLines - lines.length}A`);
    }
    renderedLines = lines.length;
  };

  let timer = null;
  if (isTTY) {
    render();
    timer = setInterval(render, 50);
  } else {
    console.log(`▶ Scanning ${targetDir}...`);
  }

  const outputPath = config.output ? path.resolve(config.output) : null;
  const makeOpts = {
    maxFiles: config.maxFiles,
    pieceLength: config.pieceLength,
  };
  const onDone = (err, torrent) => {
    if (timer) clearInterval(timer);
    if (isDemo) {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
    if (err) {
      console.error(`\n✖ Error: ${err.message}`);
      process.exitCode = 1;
      return;
    }

    overallPercent = 100;
    for (const state of fileMap.values()) {
      state.hashed = state.length;
      state.status = 'done';
    }
    completedFiles = totalFiles;
    render();

    const elapsed = ((Date.now() - startedAt) / 1000).toFixed(2);
    const saved = outputPath ? ` | saved=${outputPath}` : '';
    console.log(
      `\n✔ Created torrent in ${elapsed}s | infoHash=${torrent.infoHash()} | files=${totalFiles.toLocaleString()} | size=${formatBytes(hasher.totalSize)} | pieces=${hasher.pieces.toLocaleString()}${saved}`,
    );
  };

  const hasher = outputPath
    ? nt.makeWrite(
        outputPath,
        'http://tracker.example.com/announce',
        targetDir,
        makeOpts,
        onDone,
      )
    : nt.make(
        'http://tracker.example.com/announce',
        targetDir,
        makeOpts,
        onDone,
      );

  const syncTasks = () => {
    pieceSize = hasher.pieceLength;
    while (syncedTasks < hasher.filetasks.length) {
      const task = hasher.filetasks[syncedTasks++];
      const fullPath = path.resolve(baseDir, ...task.path);
      const startPiece = task.piece;
      const endPiece =
        task.length === 0
          ? startPiece
          : Math.floor((task.offset + task.length - 1) / pieceSize) +
            startPiece;

      const state = {
        id: fullPath,
        label: task.path.join('/'),
        length: task.length,
        hashed: 0,
        status: task.length === 0 ? 'done' : 'queued',
        startPiece,
        endPiece,
      };
      if (state.status === 'done') completedFiles++;
      fileMap.set(fullPath, state);

      for (let p = startPiece; p <= endPiece; p++) {
        const list = pieceToFiles.get(p);
        if (list) list.push(state);
        else pieceToFiles.set(p, [state]);
      }
    }
    totalFiles = Math.max(foundFiles, hasher.filetasks.length);
  };

  hasher.on('stat', (file, found, pending) => {
    foundFiles = found;
    pendingStats = pending;
    lastStatFile = path.relative(targetDir, file) || '.';
    syncTasks();
  });

  hasher.on('ready', () => {
    scanDone = true;
    hashingStarted = true;
    syncTasks();
    totalFiles = hasher.filetasks.length;

    if (isTTY) {
      render();
    } else {
      console.log(
        `▶ Found ${totalFiles.toLocaleString()} files (${formatBytes(hasher.totalSize)}), hashing with maxFiles=${config.maxFiles}...`,
      );
    }
  });

  hasher.on('open', (file) => {
    hashingStarted = true;
    syncTasks();
    const state = fileMap.get(file);
    if (!state || state.status === 'done') return;
    state.status = 'active';
    assignSlot(state);
  });

  hasher.on('hash', (index) => {
    hashingStarted = true;
    syncTasks();
    const states = pieceToFiles.get(index);
    if (!states) return;
    for (const state of states) {
      if (state.status === 'done') continue;
      state.status = 'active';
      assignSlot(state);
      state.hashed = Math.min(state.length, state.hashed + pieceSize);
      if (state.hashed >= state.length) {
        state.status = 'done';
        completedFiles++;
      }
    }
  });

  hasher.on('progress', (percent, speed) => {
    overallPercent = percent;
    currentSpeed = speed;
  });
};

run();
