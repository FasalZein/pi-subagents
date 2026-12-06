import { readFileSync, statSync } from "node:fs";

interface CachedAgentFile {
	/** Device, inode, size, mtime and ctime (ns) of the file when it was read. */
	stamp: string;
	/** The stamp proves the content: the file changed well before it was read. */
	settled: boolean;
	content: string;
	parsed: unknown;
}

/**
 * A file changed within this window of its read may change again with the same
 * timestamp on a coarse-clock file system (2 s on FAT), so its stamp alone does
 * not prove the content; it is read again and compared, as git treats a racily
 * clean index entry.
 */
const STAMP_SETTLE_NS = 2_000_000_000n;

/** Parse results by file and parse inputs. */
const agentFileCache = new Map<string, CachedAgentFile>();

/**
 * Parse an agent file, reusing the last parse while the file is unchanged.
 * Each call stats the file, so an edited or removed file shows on the next
 * call; only the read and the parse of an unchanged file are skipped. `key`
 * names every parse input besides the content. Each call returns its own copy,
 * as when every call parsed afresh.
 */
export function parseAgentFileCached<T>(path: string, key: string, parse: (content: string) => T): T {
	const now = BigInt(Date.now()) * 1_000_000n;
	const stat = statSync(path, { bigint: true });
	const stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
	const cacheKey = JSON.stringify([path, key]);
	const cached = agentFileCache.get(cacheKey);
	if (cached?.settled && cached.stamp === stamp) return structuredClone(cached.parsed as T);
	const content = readFileSync(path, "utf8");
	const parsed = cached?.content === content ? (cached.parsed as T) : parse(content);
	const settled = now - stat.ctimeNs > STAMP_SETTLE_NS && now - stat.mtimeNs > STAMP_SETTLE_NS;
	agentFileCache.set(cacheKey, { stamp, settled, content, parsed });
	return structuredClone(parsed);
}
