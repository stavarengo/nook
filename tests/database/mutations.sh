#!/usr/bin/env bash
# Applies one behaviour-breaking edit at a time to dist/, runs the tests named in its fourth field (the database tests by default), and expects failures.
# Run after `pnpm build`. It restores each file; rebuild if a run is interrupted.
set -u
cd "$(dirname "$0")/../.."
mutants=(
  "dist/database/index-key.js|(high ^ 0x80000000) >>> 0|high"
  "dist/database/index-key.js|bytes.push(ESCAPE, ESCAPED_ZERO)|bytes.push(byte)"
  "dist/database/cursor.js|!timingSafeEqual(actual, expected)|false"
  "dist/database/session.js|if (budget[name] > limits[mapping[name]])|if (false)"
  "dist/database/session.js|lower = prefixUpperBound(encodeIndexTuple([...eqValues, undefined], maxIndexKeyBytes));|lower = prefix;"
  "dist/database/session.js|if (context.operationFailed) {\n            throw context.operationError;\n        }\n        return result;|return result;"
  "dist/database/memory-store.js|this.states.set(appId, next);\n                return result;|return result;"
  "dist/database/memory-store.js|this.changes[index] = cloneJson(change);|this.changes.push(cloneJson(change));"
  "dist/database/memory-store.js|bytes > APP_CHANGE_JOURNAL_LIMITS.maxRetainedBytes|false"
  "dist/database/sqlite-store.js|ORDER BY ie.sort_key \${dir}, ie.seq \${dir}|ORDER BY ie.row_id \${dir}"
  "dist/database/sqlite-store.js|db.exec(\"COMMIT\");\n                    return result;\n                }\n                catch (error) {\n                    try {\n                        db.exec(\"ROLLBACK\");|db.exec(\"COMMIT\");\n                    return result;\n                }\n                catch (error) {\n                    try {\n                        db.exec(\"COMMIT\");"
  "dist/database/sqlite-store.js|reader.exec(\"BEGIN\");\n            let tx;|let tx;"
  "dist/database/sqlite-store.js|if (version > SQLITE_STORE_FORMAT_VERSION)|if (false)"
  "dist/database/sqlite-store.js|writer.exec(\"PRAGMA synchronous = FULL\");|writer.exec(\"PRAGMA synchronous = OFF\");"
  "dist/database/sqlite-store.js|writer.exec(\"PRAGMA journal_mode = WAL\");|writer.exec(\"PRAGMA journal_mode = DELETE\");"
  "dist/database/sqlite-store.js|writer.exec(\`PRAGMA journal_size_limit = \${WAL_SIZE_LIMIT_BYTES}\`);|"
  "dist/database/sqlite-store.js|assertDatabaseBelongsTo(writer, version, appId, dbPath);\n            writer.exec(\"PRAGMA journal_mode = WAL\");|writer.exec(\"PRAGMA journal_mode = WAL\");\n            assertDatabaseBelongsTo(writer, version, appId, dbPath);"
  "dist/database/sqlite-store.js|if (owner !== appId)|if (false)"
  "dist/database/sqlite-store.js|get db() {\n        assertTransactionOpen(this.closed);|get db() {"
  "dist/database/sqlite-store.js|if (tx) {\n                    tx.closed = true;|if (tx) {"
  "dist/database/sqlite-store.js|tx.closed = true;\n                    }\n                    assertTransactionDeadline(deadlineAt);|}\n                    assertTransactionDeadline(deadlineAt);"
  "dist/database/sqlite-store.js|handle.readerCount < this.maxReaders|true"
  "dist/database/sqlite-store.js|return await this.withinReadDeadline(fn(tx));|return await fn(tx);"
  "dist/database/sqlite-store.js|syncDirectory(appDatabaseDir);|"
  "dist/database/sqlite-store.js|rmSync(appDatabaseDir, { force: true, recursive: true });\n                syncDirectory(this.dataDir);|rmSync(appDatabaseDir, { force: true, recursive: true });"
  "dist/database/sqlite-store.js|catch {\n                // A database this runtime cannot open|catch (error) {\n                throw error;\n                // A database this runtime cannot open"
  "dist/database/session.js|if (context.closed) {|if (false) {"
  "dist/database/memory-store.js|get state() {\n        assertTransactionOpen(this.closed);|get state() {"
  "dist/database/schema-change.js|confirmed.get(table) !== rowCount|false"
  "dist/database/export.js|payload.queryFingerprint !== fingerprint|false"
  "dist/database/schema.js|if (!fields.includes(\"createdAt\")) {|if (false) {"
  "dist/runtime.js|truncated = true;|truncated = false;"
  "dist/source-store.js|isRootEntry && entry.name === \"nook.json\"|false"
  "dist/cli/db-export.js|await streamFinished.catch(() => undefined);\n        await rm(tempPath, { force: true });|await streamFinished.catch(() => undefined);"
  "dist/cli/db-export.js|compareIndexKeys(rowKey, previousRowKey) <= 0|compareIndexKeys(rowKey, previousRowKey) < 0"
  "dist/disk-storage.js|const handle = await open(dir, \"r\");\n    try {\n        await handle.sync();|const handle = await open(dir, \"r\");\n    try {|tests/server/disk-storage.test.ts"
  "dist/disk-storage.js|await handle.writeFile(contents);\n            await handle.sync();|await handle.writeFile(contents);|tests/server/disk-storage.test.ts"
  "dist/disk-storage.js|await syncDir(targetDir);|                                       |tests/server/disk-storage.test.ts"
  "dist/disk-storage.js|await syncDir(path.dirname(current));\n                    if (current === createdFrom)|if (current === createdFrom)|tests/server/disk-storage.test.ts"
  "dist/disk-storage.js|await syncDir(path.dirname(current));\n            synced.push(current);|synced.push(current);|tests/server/disk-storage.test.ts"
  "dist/disk-storage.js|await syncDir(path.dirname(targetPath));|                                       |tests/server/disk-storage.test.ts"
  "dist/disk-storage.js|await syncDir(path.dirname(targetDir));|                                       |tests/server/disk-storage.test.ts"
  "dist/disk-storage.js|current !== this.rootDir && !this.durableDirs.has(current)|current !== path.dirname(current) && !this.durableDirs.has(current)|tests/server/disk-storage.test.ts"
  "dist/disk-storage.js|bodyChecksum(body) !== header.sha256|false|tests/server/disk-storage.test.ts"
  "dist/disk-storage.js|mtimeMs < cutoff|mtimeMs < 0|tests/server/disk-storage.test.ts"
  "dist/disk-storage.js|if (!(error instanceof UnreadableObjectError)) {|if (true) {|tests/server/disk-storage.test.ts tests/server/storage.test.ts"
  "dist/disk-storage.js|parsed.version > DISK_STORAGE_FORMAT_VERSION|false|tests/server/disk-storage.test.ts"
  "dist/disk-storage.js|if (raw === null) {\n                throw|if (false) {\n                throw|tests/server/disk-storage.test.ts"
  "dist/disk-storage.js|for (const segment of segments) {\n        validateSegment(segment, \"key\");|for (const segment of []) {\n        validateSegment(segment, \"key\");|tests/server/disk-storage.test.ts tests/server/storage.test.ts"
)
survived=0
for mutant in "${mutants[@]}"; do
  IFS='|' read -r file from to tests <<<"$mutant"
  cp "$file" "$file.orig"
  node -e '
const fs = require("fs");
const [file, from, to] = process.argv.slice(1).map((s, i) => i ? s.replace(/\\n/g, "\n") : s);
const text = fs.readFileSync(file, "utf8");
if (!text.includes(from)) { console.error(`pattern not found in ${file}: ${from}`); process.exit(3); }
fs.writeFileSync(file, text.replace(from, to));
' "$file" "$from" "$to" || { mv "$file.orig" "$file"; survived=$((survived + 1)); continue; }
  fails=$(node --import ./tests/helpers/guard.ts --test ${tests:-tests/database/*.test.ts} 2>&1 | sed -n 's/^ℹ fail //p')
  mv "$file.orig" "$file"
  if [ "${fails:-0}" = "0" ]; then survived=$((survived + 1)); status=SURVIVED; else status="killed ($fails failing)"; fi
  printf '%-28s %s\n' "$(basename "$file")" "$status: ${from:0:60}"
done
echo "survived: $survived of ${#mutants[@]}"
