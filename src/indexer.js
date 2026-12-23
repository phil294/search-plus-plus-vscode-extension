let path = require('path')
const { mkdirSync, existsSync, rmSync, readFileSync } = require('fs')
const micromatch = require('micromatch')
const { log_debug, log_info, log_error, log_warn } = require('./log')
const { word_split_regex } = require('./global')
const { line_preview, plain_match_index, is_deprioritized_path, block_regex, fs_path } = require('./util')
const BetterSqlite3 = require('better-sqlite3')

// A single index_docs() call blocks the worker thread synchronously (better-sqlite3 is sync).
// Batches slower than this get a phase breakdown logged (at info level) so pathological files/phases
// are visible without flooding the log on healthy batches.
const index_docs_slow_ms = 1500

// Upper bound on a search query / regex literal fed to the trigram FTS. A pasted huge string (e.g. a
// whole file) would otherwise become a trigram phrase of tens of thousands of terms, and FTS5 loads and
// intersects the position lists of every term across the whole index -> unbounded memory (OOM). The FTS
// is only a prefilter (line_re / the real RegExp re-check each candidate line), so bounding what it sees
// never drops a real match. 1000 chars is far beyond any real "find in files" query (verified safe).
const MAX_QUERY_LEN = 1000
// And a cap on how many whitespace-separated tokens drive the FTS phrase, so pasting a file full of
// spaces can't AND together thousands of phrases. The full token set is still enforced by the re-check.
const MAX_FTS_TOKENS = 32
// The trigram indexes are detail=none (no positions, ~1/3 the size), which can't do phrase queries: a substring
// becomes the AND of its trigrams, a superset the line re-check narrows down. Long strings use a spread sample.
const MAX_FTS_TRIGRAMS = 48
// search_lines pages through FTS candidates until `limit` lines pass the re-check, up to this many times `limit`
const max_candidate_factor = 5

// Caps for search_lines_in_files (terms anywhere in a file), which can't stream a LIMIT like search_lines.
const files_search_max_files = 200
const files_search_max_lines_per_file = 10
const files_search_budget_ms = 3000
// search_block reads candidate files from disk; bounds how many it considers.
const block_search_max_candidates = 2000

// Heavy delete/insert churn (every branch switch re-indexes tens of thousands of files) piles freed
// pages onto the freelist, and without auto_vacuum SQLite never hands them back to the OS — the file
// only ratchets up to its high-water mark (observed: 4.5 -> 11 GiB). A full VACUUM reclaims it but
// rewrites the whole file (minutes on a multi-GB index). Instead we create the db with auto_vacuum =
// incremental and, after a sync, hand back the freelist once it exceeds this fraction of the file.
const incremental_vacuum_min_free_ratio = 0.1
// Cap pages reclaimed per call so a single post-sync reclaim can't stall the writer for long; the rest
// drains over subsequent syncs. 50000 * 8 KiB page ~= 390 MiB per call.
const incremental_vacuum_max_pages = 50000

// Thin adapter giving better-sqlite3 the call surface the code used with node-sqlite3-wasm:
// exec(sql), run(sql, params?), all(sql, params?), and prepare(sql) -> { run(values), finalize() }.
class Db {
	/** @param {string} db_path @param {{readonly?:boolean}} [opts] */
	constructor(db_path, { readonly = false } = {}) {
		this._db = new BetterSqlite3(db_path, readonly ? { readonly: true, fileMustExist: true } : {})
	}

	/** @param {string} sql */
	exec(sql) {
		this._db.exec(sql)
	}

	/**
	 * @param {string} sql
	 * @param {any[]} [params]
	 */
	run(sql, params) {
		return params === undefined ? this._db.prepare(sql).run() : this._db.prepare(sql).run(params)
	}

	/**
	 * @param {string} sql
	 * @param {any[]} [params]
	 * @returns {any[]}
	 */
	all(sql, params) {
		return params === undefined ? this._db.prepare(sql).all() : this._db.prepare(sql).all(params)
	}

	/**
	 * @param {string} sql
	 * @param {any[]} [params]
	 * @returns {any}
	 */
	get(sql, params) {
		return params === undefined ? this._db.prepare(sql).get() : this._db.prepare(sql).get(params)
	}

	/** @param {string} sql */
	prepare(sql) {
		let stmt = this._db.prepare(sql)
		// finalize() is a no-op: better-sqlite3 manages statement lifetimes itself; kept for call-site parity.
		return { run: (/** @type {any[]} */ values) => stmt.run(values), finalize: () => {} }
	}

	/** Register a scalar SQL function (arity inferred from fn.length). */
	register_function(/** @type string */ name, /** @type {(...args:any[])=>any} */ fn) {
		this._db.function(name, fn)
	}

	close() {
		this._db.close()
	}
}

/**
 * @typedef {object} FileMeta
 * @property {string} path
 * @property {number} mtime
 * @property {number} size
 * @property {boolean} [index_content] `false` records the file name-only (gitignored files, shown in the picker but not content-indexed). Defaults to indexed.
 */

/**
 * @typedef {object} IndexDoc
 * @property {string} path
 * @property {string|null} text `null` means the file is recorded but its contents are not indexed (binary/oversized).
 * @property {number} mtime
 * @property {boolean} [content_indexed] whether this file's contents were meant to be full-text indexed. Persisted so a settings change (e.g. `search.useIgnoreFiles`) that flips it re-indexes the file even when its mtime is unchanged.
 */

/**
 * @typedef {object} IndexDocStored
 * @property {string} path
 * @property {number} mtime
 */

/** wrapper around sqlite3 fts (better-sqlite3). Owned by the indexing worker thread (single db connection). */
module.exports.Indexer = class {
	constructor(/** @type {{storage_path:string, rows_per_chunk?:number, min_word_length?:number, extra_pragmas?:string, readonly?:boolean}} */ { storage_path, rows_per_chunk = 500, min_word_length = 3, extra_pragmas = '', readonly = false }) {
		this.word_split_regex = word_split_regex
		this.rows_per_chunk = rows_per_chunk
		this.min_word_length = min_word_length
		this.extra_pragmas = extra_pragmas
		this.readonly = readonly
		let index_path = path.join(storage_path, 'index')
		if (! existsSync(index_path))
			mkdirSync(index_path, { recursive: true })
		log_debug('search index: ' + index_path)

		let db_path = path.join(index_path, 'index6.db') // version bump after scheme change
		this.db = new Db(db_path, { readonly })
		this.db.register_function('is_dep', (/** @type any */ p) => is_deprioritized_path(String(p)) ? 1 : 0)

		// path_ok() lets search_lines push the include/exclude path filter INTO the SQL, so the LIMIT
		// counts only rows that actually pass it. Filtering after a LIMIT starved restrictive filters: a
		// common term + `include: *.js` returned nothing because the first LIMIT rows (rowid order) were
		// all non-js files and got discarded before any js file was reached. The predicate is swapped in
		// per query via _search_path_ok; _search_scan_count records how many rows it examined (diagnostics).
		this._search_path_ok = /** @type {((p:string)=>boolean)|null} */ (null)
		this._search_scan_count = 0
		this.db.register_function('path_ok', (/** @type any */ p) => {
			this._search_scan_count++
			if (this._search_path_ok && ! this._search_path_ok(String(p)))
				return 0
			return 1
		})

		if (readonly) {
			// A read-only connection can't create schema or change journal mode (the writer owns those);
			// only the connection-local pragmas are safe and worth setting.
			this.init_db_readonly()
			return
		}
		try {
			this.init_db()
		} catch (e) {
			if (e.message === 'database is locked')
				if (existsSync(db_path + '.lock')) {
					log_error('Unexpected error: Database is locked. Maybe the extension crashed last time? Deleting the lock and trying again.')
					rmSync(db_path + '.lock', { recursive: true })
					this.init_db()
				} else
					throw 'Unexpected error: Database is locked, but no lock file was found. Cannot continue.'
			else
				throw e
		}
		try {
			this.db.all('select path, mtime from file limit 1')
		} catch (e) {
			if (e.message.includes('database disk image is malformed')) {
				log_warn(e.message + '. Recreating database......')
				rmSync(db_path, { recursive: true })
				rmSync(db_path + '-journal', { recursive: true })
				this.init_db()
			} else
				throw e
		}
	}

	init_db() {
		// Schema (fts5 docs @ sqlite.org/fts5.html):
		//   file          — one row per indexed path (+ mtime and the content-indexed intent flag).
		//   file_content  — the word list per file powering autocomplete and go-to-definition, indexed
		//                   case-insensitively (ascii-only without ICU); fts trigram can't do whole-word/frequency lookups.
		//   line          — one row per non-empty source line (file_id, 1-based line_no, text). Storing
		//                   the line text lets a search return the matching file + line number + preview
		//                   directly from the index, with NO file reads at query time.
		//   line_search_fts_trigram — contentless trigram index over line text (substring search). Kept
		//                   in sync with `line` by the two triggers below; we retrieve text/line_no by
		//                   joining fts.rowid back to `line`. recursive_triggers is off (default), so an
		//                   FK-cascade delete of a `line` row does NOT fire line_ad — callers that need
		//                   the fts updated delete from `line` explicitly (see delete_doc_by_path).
		this.db.exec(`
			pragma page_size = 8192;
			pragma auto_vacuum = incremental;
			pragma journal_mode = wal;
			pragma foreign_keys = on;
			pragma synchronous = normal;
			pragma temp_store = memory;
			pragma cache_size = -262144;
			pragma mmap_size = 2147483648;
			${this.extra_pragmas}
			create table if not exists file(id integer primary key autoincrement, path text unique, mtime number, content_indexed integer);
			create table if not exists file_content(file_id integer references file(id) on delete cascade on update restrict, word text, primary key (file_id, word)) without rowid;
			create table if not exists line(id integer primary key, file_id integer references file(id) on delete cascade on update restrict, line_no integer, text text);
			create index if not exists idx_line_file_id on line(file_id);
			create virtual table if not exists line_search_fts_trigram using FTS5(text, content='', tokenize='trigram', contentless_delete=1, detail=none);
			create trigger if not exists line_ai after insert on line begin
				insert into line_search_fts_trigram(rowid, text) values (new.id, new.text);
			end;
			create trigger if not exists line_ad after delete on line begin
				delete from line_search_fts_trigram where rowid = old.id;
			end;
		`)
		// an index from before the word table change gets it in upgrade() instead of blocking startup here
		if (! this._has_word_lower())
			this.create_word_indexes()
	}

	_has_word_lower() {
		return this.db.all('pragma table_info(file_content)').some(c => c.name === 'word_lower')
	}

	/** One-time conversion of an index from an older schema (detail=full trigram index, word table with a
	 * lowercased copy) without re-reading any file. Searches keep working on the old tables meanwhile.
	 * @returns whether anything was converted */
	async upgrade(/** @type {(p:number)=>void} */ on_progress, /** @type {()=>Promise<void>} */ yield_fn) {
		let t = Date.now()
		let fts = await upgrade_fts_detail_none(this.db, 'line_search_fts_trigram', 'line', async p => {
			on_progress(p * 0.8)
			await yield_fn()
		})
		let words = this._has_word_lower()
		if (words) {
			on_progress(0.8)
			this.db.exec('drop index if exists idx_file_content_word; drop index if exists idx_file_content_word_lower; alter table file_content drop column word_lower')
			this.create_word_indexes()
		}
		if (fts || words)
			log_info(`index upgrade (${[fts && 'trigram index', words && 'word table'].filter(Boolean).join(', ')}) done in ${((Date.now() - t) / 1000).toFixed(1)}s`)
		return fts || words
	}

	/** Read-only connection setup: only connection-local pragmas (no schema/journal writes). The writer
	 * connection owns the schema; this one reads the last-committed WAL snapshot in parallel with writes. */
	init_db_readonly() {
		this.db.exec(`
			pragma cache_size = -262144;
			pragma mmap_size = 2147483648;
			pragma temp_store = memory;
		`)
	}

	/** Drop the file_content word lookup indexes so a large bulk (re)index only maintains the primary
	 * key. Recreate with create_word_indexes() once done; building an index in one sorted pass is far
	 * cheaper than maintaining it across millions of random per-row inserts. Full-scan use only. */
	drop_word_indexes() {
		this.db.exec('drop index if exists idx_file_content_word_nocase;')
	}

	create_word_indexes() {
		this.db.exec('create index if not exists idx_file_content_word_nocase on file_content(word collate nocase);')
	}

	/** Wipe every indexed file and its content. Used by the manual "Rebuild Index" command so the next
	 * full scan reindexes from scratch. file_content and line rows cascade via the foreign key; the
	 * contentless FTS is cleared explicitly (a cascade delete of `line` does not fire the sync trigger
	 * because recursive_triggers is off). A db created before auto_vacuum was enabled can't switch mode
	 * without a VACUUM, so we do it here while the db is empty (near-instant): the rebuilt index then
	 * stays compact as the freelist is handed back after each sync (see maybe_incremental_vacuum). */
	clear_all() {
		this.db.exec('delete from line_search_fts_trigram; delete from file;')
		this.db.exec('pragma auto_vacuum = incremental; vacuum;')
	}

	/** Folds the WAL back into the main db file. Passive auto-checkpointing alone can lag far behind
	 * during a large (re)index, leaving index6.db-wal at hundreds of MB until VS Code restarts; call
	 * this once a batch of writes is done (not per-write, since TRUNCATE blocks concurrent readers). */
	checkpoint() {
		let t = Date.now()
		let result = this.db.get('pragma wal_checkpoint(TRUNCATE)')
		log_debug(`wal_checkpoint(TRUNCATE) ${Date.now() - t}ms`, result)
	}

	/** Hand the accumulated freelist back to the OS after a sync, bounded so the writer never stalls
	 * long (the rest drains over later syncs). Only runs once the freelist exceeds a fraction of the
	 * file, so a near-compact db is left alone. No-op on a db created without auto_vacuum = incremental
	 * (a pre-existing index6.db stays as-is until the "Rebuild Index" command converts it). */
	maybe_incremental_vacuum() {
		let page_count = Number(this.db.get('pragma page_count').page_count)
		let freelist = Number(this.db.get('pragma freelist_count').freelist_count)
		if (! page_count || freelist / page_count < incremental_vacuum_min_free_ratio)
			return
		if (Number(this.db.get('pragma auto_vacuum').auto_vacuum) !== 2) {
			if (! this._vacuum_hint_logged)
				log_info(`${(freelist * 8192 / 1073741824).toFixed(1)} GiB of the index file is unused space that can't be reclaimed automatically (index created before incremental auto_vacuum). Run "Search++: Rebuild Index" once to fix.`)
			this._vacuum_hint_logged = true
			return
		}
		let t = Date.now()
		this.db.exec(`pragma incremental_vacuum(${incremental_vacuum_max_pages})`)
		let after = Number(this.db.get('pragma freelist_count').freelist_count)
		log_info(`incremental_vacuum: reclaimed ${freelist - after} of ${freelist} free pages in ${Date.now() - t}ms`)
	}

	index_docs(/** @type {IndexDoc[]} */ docs) {
		let t_start = Date.now()
		let paths = docs.map(d => d.path)
		this.db.exec('begin transaction')
		// all at the same time is about 40% faster than docs.length individual `.run()`s, that's why all these weird prp stmts are built up like this
		let single_qmarks_paths = new Array(docs.length).fill('?').join(',')
		let file_row_placeholders = new Array(docs.length).fill('(?,?,?)').join(',')
		this.delete_doc_by_path(...paths)
		let t_delete = Date.now()
		this.db.run(`insert into file (path, mtime, content_indexed) values ${file_row_placeholders}`, docs.map(d => [d.path, d.mtime, d.content_indexed ? 1 : 0]).flat())
		let new_ids = this.db.all(`select id, path from file where path in (${single_qmarks_paths})`, paths)
		let new_id_by_path = new_ids.reduce((/** @type {Record<string, number>} */ all, { id, path }) => { all[String(path)] = Number(id); return all }, {})
		let t_file = Date.now()
		// Only docs with actual text content get their contents indexed. Binary/oversized files
		// (text === null) are still recorded above as file rows only, so the file picker can link
		// to them and so they are not rescanned every time.
		let content_docs = docs.filter(doc => doc.text != null)
		let text_chars = 0
		let word_count = 0
		let line_count = 0
		let t_fts = t_file
		let t_words = t_file
		if (content_docs.length) {
			for (let doc of content_docs)
				text_chars += String(doc.text).length
			// Line index: one row per non-empty source line. Storing the text lets a search return the
			// matching line + line number straight from the DB (no file reads at query time). The line_ai
			// trigger mirrors each inserted row into the contentless trigram FTS. line_no is 1-based over the
			// ORIGINAL file (empty lines still count) so it points at the right line when the file is opened.
			let line_rows = []
			for (let doc of content_docs) {
				let file_id = new_id_by_path[doc.path]
				let lines = String(doc.text).split('\n')
				for (let i = 0; i < lines.length; i++) {
					let text = /** @type {string} */ (lines[i])
					if (text.charCodeAt(text.length - 1) === 13) // strip a trailing \r from CRLF files
						text = text.slice(0, -1)
					if (text.length < 3) // trigram tokenizer emits nothing for <3 chars, so such a line can never match
						continue
					line_rows.push([file_id, i + 1, text])
				}
			}
			line_count = line_rows.length
			const line_rows_per_chunk = this.rows_per_chunk
			let full_line_chunks = Math.floor(line_rows.length / line_rows_per_chunk)
			if (full_line_chunks) {
				let stmt = this.db.prepare(`insert into line (file_id, line_no, text) values ${new Array(line_rows_per_chunk).fill('(?,?,?)').join(',')}`)
				for (let i = 0; i < full_line_chunks; i++)
					stmt.run(line_rows.slice(i * line_rows_per_chunk, (i + 1) * line_rows_per_chunk).flat())
				stmt.finalize()
			}
			let line_remainder = line_rows.slice(full_line_chunks * line_rows_per_chunk)
			if (line_remainder.length)
				this.db.run(`insert into line (file_id, line_no, text) values ${new Array(line_remainder.length).fill('(?,?,?)').join(',')}`, line_remainder.flat())
			t_fts = Date.now()
			// And this requires manual splitting.
			let docs_with_words = content_docs.map(doc => ({
				path: doc.path,
				words: [...new Set((String(doc.text).match(this.word_split_regex) || [])
					.filter(w => w.length >= this.min_word_length))],
			}))
			let rows = docs_with_words.flatMap(doc => doc.words.map(word => [new_id_by_path[doc.path], word]))
			word_count = rows.length
			// Reusing ONE prepared multi-row insert is dramatically faster than re-preparing a fresh
			// statement per chunk: statement preparation (not the actual b-tree insert) dominated indexing
			// time on word-heavy files (e.g. a single .po batch stalled minutes). 500 rows stays well below
			// SQLite's bound-parameter limit while minimising per-statement preparation overhead.
			const rows_per_chunk = this.rows_per_chunk
			log_debug(`Inserting total ${rows.length} words = ${Math.ceil(rows.length / rows_per_chunk)} chunks into file_content`)
			let full_chunks = Math.floor(rows.length / rows_per_chunk)
			if (full_chunks) {
				let stmt = this.db.prepare(`insert or ignore into file_content (file_id, word) values ${new Array(rows_per_chunk).fill('(?,?)').join(',')}`)
				for (let i = 0; i < full_chunks; i++)
					stmt.run(rows.slice(i * rows_per_chunk, (i + 1) * rows_per_chunk).flat())
				stmt.finalize()
			}
			let remainder = rows.slice(full_chunks * rows_per_chunk)
			if (remainder.length)
				this.db.run(`insert or ignore into file_content (file_id, word) values ${new Array(remainder.length).fill('(?,?)').join(',')}`, remainder.flat())
			t_words = Date.now()
		}
		// TODO: insert into fts(fts) values ('optimize')
		// other optimize..?
		this.db.exec('commit')
		let t_commit = Date.now()
		if (t_commit - t_start > index_docs_slow_ms) {
			let biggest_path = ''
			let biggest_chars = 0
			for (let doc of content_docs)
				if (doc.text != null && String(doc.text).length > biggest_chars) {
					biggest_chars = String(doc.text).length
					biggest_path = doc.path
				}
			log_info(`slow index batch ${t_commit - t_start}ms: delete=${t_delete - t_start} file+ids=${t_file - t_delete} lines=${t_fts - t_file} words=${t_words - t_fts} commit=${t_commit - t_words} | docs=${docs.length} content=${content_docs.length} lines=${line_count} words=${word_count} text=${(text_chars / 1024 / 1024).toFixed(1)}MB biggest=${(biggest_chars / 1024 / 1024).toFixed(1)}MB ${biggest_path}`)
		}
	}

	async delete_doc_by_path(/** @type {string[]} */ ...paths) {
		// Chunked to stay under SQLite's bound-parameter limit: a full scan can pass tens of thousands
		// of removed paths at once, which would otherwise throw "too many SQL variables".
		const chunk = 500
		for (let i = 0; i < paths.length; i += chunk) {
			let group = paths.slice(i, i + chunk)
			let qmarks = new Array(group.length).fill('?').join(',')
			let old_ids = this.db.all(`select id from file where path in (${qmarks})`, group).map(r => Number(r.id))
			// Delete the file's lines explicitly (not via the FK cascade of the file delete below): the
			// line_ad trigger keeps the contentless FTS in sync, and recursive_triggers is off so a cascade
			// delete would leave the FTS rows orphaned.
			if (old_ids.length)
				this.db.run(`delete from line where file_id in (${new Array(old_ids.length).fill('?').join(',')})`, old_ids)
			this.db.run(`delete from file where path in (${qmarks})`, group)
		}
	}

	/** not returning text contents here */
	// TODO: rename to path_meta everywhere
	all_meta_docs() {
		let rows = this.db.all('select path, mtime, content_indexed from file')
		for (let row of rows) {
			row.mtime = Number(row.mtime)
			row.content_indexed = !! row.content_indexed
		}
		// TODO: indexdoc has a .text prop ...?
		return /** @type {IndexDoc[]} */ (rows)
	}

	/** The `limit` most recently modified files. Without `include_ignored`, files recorded name-only
	 * (gitignored, when search.useIgnoreFiles is on) are left out. */
	recent_files(/** @type number */ limit, /** @type boolean */ include_ignored) {
		return this.db.all(`select path, mtime from file ${include_ignored ? '' : 'where content_indexed = 1'} order by mtime desc, path limit ?`, [limit])
			.map(r => ({ path: String(r.path), mtime: Number(r.mtime) }))
	}

	/** The file picker's empty-query order: non-vendor before vendor/build dirs, then newest, then shortest. */
	picker_default_order(/** @type number */ limit) {
		return this.db.all('select path from file order by is_dep(path), mtime desc, length(path) limit ?', [limit]).map(r => String(r.path))
	}

	autocomplete_word(/** @type string */ word, /** @type number */ limit) {
		log_debug('autocompleting', word, 'with limit', limit)
		let start = Date.now()
		// Prefix lookup over the word table, ordered by document frequency. A prefix LIKE is a range scan on the
		// nocase word index; the trigram index can't serve this (its terms are three-letter fragments).
		let words = this.db.all("select word from file_content where word like ? escape '\\' group by word order by count(*) desc limit ?",
			[word.replace(/[\\%_]/g, ch => '\\' + ch) + '%', limit])
			.map(r => r.word)
		log_debug(`autocomplete search time: ${(Date.now() - start) / 1000} seconds`)
		return words
	}

	find_paths_by_word(/** @type string */ word, /** @type number */ limit) {
		let start = Date.now()
		log_debug('find paths by word', word)
		// `collate nocase` uses the word index, the second comparison keeps the lookup case-sensitive
		let paths = this.db.all('select path from file_content left join file on file.id = file_content.file_id where word = ? collate nocase and word = ? limit ?', [word, word, limit])
			.map(r => r.path)
		log_debug(`find paths search time: ${(Date.now() - start) / 1000} seconds`)
		return paths.map(p => String(p))
	}

	/** Candidate paths (with mtime, unix seconds) for the file picker's fuzzy matcher. Each lowercased
	 * token becomes a `%c1%c2%...%` LIKE pattern, i.e. exactly the subsequence the JS matcher accepts,
	 * so this prefilter is a lossless superset (no false negatives) that runs the full scan in C off the
	 * UI thread. Ordered by path length so a truncating LIMIT keeps the most concise candidates. */
	find_paths_fuzzy(/** @type string[] */ tokens, /** @type number */ limit) {
		if (! tokens.length)
			return []
		let clauses = []
		/** @type {any[]} */
		let params = []
		for (let token of tokens) {
			let pattern = '%'
			for (let ch of token.toLowerCase())
				pattern += (ch === '%' || ch === '_' || ch === '\\' ? '\\' + ch : ch) + '%'
			clauses.push("path like ? escape '\\'")
			params.push(pattern)
		}
		params.push(limit)
		return this.db.all(`select path, mtime from file where ${clauses.join(' and ')} order by length(path) limit ?`, params)
			.map(r => ({ path: String(r.path), mtime: Number(r.mtime) }))
	}

	/** Substring search over the line index. One FTS lookup returns matching lines with their file path,
	 * line number and text directly — no files are opened. Results are grouped by file (in the FTS's
	 * rowid order, i.e. file then line order) and capped at `limit` total matches. `filter` applies the
	 * picker/panel include/exclude/roots globs per path. */
	search_lines(/** @type {string} */ word, /** @type {number} */ limit, /** @type {{include?:string[], exclude?:string[], roots?:string[], case_sensitive?:boolean}} */ filter = {}) {
		let start = Date.now()
		word = String(word).slice(0, MAX_QUERY_LEN) // guard against an OOM-inducing trigram phrase (see MAX_QUERY_LEN)
		let words = word.split(/\s+/).filter(Boolean)
		let fts_query = trigram_query(words.slice(0, MAX_FTS_TOKENS))
		if (! fts_query)
			return { results: [], has_more: false }
		// Case sensitivity is set explicitly by the caller (a UI toggle), not inferred. The trigram index
		// is case-insensitive and cannot enforce words shorter than 3 chars, so each candidate line is
		// re-checked with a same-line regex (a lookahead per word). The line text is already in hand, so
		// this costs nothing extra and keeps precision identical to a literal scan.
		let case_sensitive = !! filter.case_sensitive
		let words_match = case_sensitive ? words : words.map(w => w.toLowerCase())
		let line_re = new RegExp('^' + words.map(w => '(?=[^\\n]*' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')').join('') + '[^\\n]*$', case_sensitive ? '' : 'i')
		let path_ok = build_path_filter(filter)
		// Push the include/exclude filter INTO SQL (via path_ok) so the LIMIT applies to rows that pass
		// it — filtering after the LIMIT made a common term + a restrictive include return nothing (the
		// first `limit` rows were all filtered out). roots don't filter here (build_path_filter only uses
		// them to relativise), so only real include/exclude globs need the pushdown.
		let has_include = !! (filter.include && filter.include.length)
		let has_exclude = !! (filter.exclude && filter.exclude.length)
		let has_path_filter = has_include || has_exclude
		let sql = 'select fts.rowid as rowid, f.path as path, l.line_no as line_no, l.text as text from line_search_fts_trigram fts inner join line l on l.id = fts.rowid inner join file f on f.id = l.file_id where fts.line_search_fts_trigram match ? and fts.rowid > ?'
		if (has_path_filter) {
			sql += ' and path_ok(f.path)'
			this._search_path_ok = path_ok
		}
		// No `order by rank`: ranking forces SQLite to materialise and sort the ENTIRE match set, whereas rowid order
		// (file/line order) streams the first `limit` rows and stops.
		sql += ' order by fts.rowid limit ?'
		this._search_scan_count = 0
		// trigram candidates aren't all real matches: page on until `limit` lines pass the re-check
		let rows = []
		let verified = 0
		let exhausted = false
		for (let after = 0; ;) {
			let page = this.db.all(sql, [fts_query, after, limit])
			rows.push(...page)
			verified += page.filter(r => line_re.test(String(r.text))).length
			exhausted = page.length < limit
			if (exhausted || verified >= limit || rows.length >= limit * max_candidate_factor)
				break
			after = Number(page[page.length - 1].rowid)
		}
		// Complete matches first: the AND query's limit can be exhausted by scattered hits (e.g. long lines)
		// before any line containing the whole phrase, so fetch the phrase separately and put it in front.
		if (words.length > 1) {
			let phrase_rows = this.db.all(sql, [trigram_query([words.join(' ')]), 0, limit])
			if (phrase_rows.length) {
				let seen = new Set(phrase_rows.map(r => r.path + '\n' + r.line_no))
				rows = [...phrase_rows, ...rows.filter(r => ! seen.has(r.path + '\n' + r.line_no))]
			}
		}
		this._search_path_ok = null
		let scanned = this._search_scan_count
		let t_query = Date.now()
		/** @type {Map<string, {line_number:number, line_text:string, score:number}[]>} */
		let by_path = new Map()
		let total_matches = 0
		let has_more = ! exhausted
		let seq_re = new RegExp(words.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*'), case_sensitive ? '' : 'i')
		for (let row of rows) {
			let text = String(row.text)
			if (! line_re.test(text))
				continue
			let file_path = String(row.path)
			let matches = by_path.get(file_path)
			if (! matches) {
				matches = []
				by_path.set(file_path, matches)
			}
			matches.push({ line_number: Number(row.line_no), line_text: line_preview(text, plain_match_index(text, words_match, case_sensitive)), score: line_score(text, words_match, seq_re, case_sensitive) })
			total_matches++
			if (total_matches >= limit) {
				has_more = true
				break
			}
		}
		let results = rank_files(by_path)
		log_debug(`search_lines: ${Date.now() - start}ms (sql+fetch ${t_query - start}ms, filter+group ${Date.now() - t_query}ms), fetched ${rows.length} rows${has_path_filter ? ` (scanned ${scanned})` : ''} -> ${results.length} files, ${total_matches} matches | fts=${fts_query}`)
		return { results, has_more }
	}

	/** Like search_lines, but each term only has to occur SOMEWHERE in the file (not on one line).
	 * Returns the matching files with their lines that contain at least one of the terms. */
	search_lines_in_files(/** @type {string} */ word, /** @type {{include?:string[], exclude?:string[], roots?:string[], case_sensitive?:boolean}} */ filter = {}) {
		let start = Date.now()
		let case_sensitive = !! filter.case_sensitive
		let words = String(word).slice(0, MAX_QUERY_LEN).split(/\s+/).filter(Boolean).slice(0, MAX_FTS_TOKENS)
		let terms = [...new Set(case_sensitive ? words : words.map(w => w.toLowerCase()))]
		// The FTS drives candidate files via ONE term, the rarest: intersecting the FTS hits of several common
		// terms costs seconds, whereas reading a candidate file's lines via idx_line_file_id is cheap.
		let counts = terms.map(t => ({ t, q: trigram_query([t]) })).filter(c => c.q)
			.map(c => ({ ...c, n: Number(this.db.get('select count(*) as n from (select rowid from line_search_fts_trigram where line_search_fts_trigram match ? limit 5000)', [c.q]).n) }))
		if (! counts.length || counts.some(c => c.n === 0))
			return { results: [], has_more: false }
		let driver = counts.reduce((a, b) => b.n !== a.n ? b.n < a.n ? b : a : b.t.length > a.t.length ? b : a)
		let path_ok = build_path_filter(filter)
		let seq_re = new RegExp(terms.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*'), case_sensitive ? '' : 'i')
		/** @type {Map<string, {line_number:number, line_text:string, score:number}[]>} */
		let by_path = new Map()
		let checked = new Set()
		let has_more = false
		let scanned_files = 0
		// Pages through the files of an FTS match (in index order), keeping those that contain every term.
		let scan = (/** @type string */ fts_query) => {
			let after = 0
			while (true) {
				if (by_path.size >= files_search_max_files || Date.now() - start > files_search_budget_ms) {
					has_more = true
					return
				}
				let hits = this.db.all('select fts.rowid as rowid, l.file_id as file_id from line_search_fts_trigram fts inner join line l on l.id = fts.rowid where fts.line_search_fts_trigram match ? and fts.rowid > ? order by fts.rowid limit 2000',
					[fts_query, after])
				if (! hits.length)
					return
				after = Number(hits[hits.length - 1].rowid)
				let ids = [...new Set(hits.map(h => Number(h.file_id)))].filter(id => ! checked.has(id))
				for (let id of ids)
					checked.add(id)
				if (! ids.length)
					continue
				let files = this.db.all(`select id, path from file where id in (${ids.map(() => '?').join(',')})`, ids).filter(f => path_ok(String(f.path)))
				if (! files.length)
					continue
				scanned_files += files.length
				/** @type {Map<number, {line_no:number, text:string}[]>} */
				let lines_by_file = new Map()
				for (let row of this.db.all(`select file_id, line_no, text from line where file_id in (${files.map(() => '?').join(',')}) order by file_id, line_no`, files.map(f => f.id))) {
					let arr = lines_by_file.get(Number(row.file_id)) || []
					lines_by_file.set(Number(row.file_id), arr)
					arr.push({ line_no: Number(row.line_no), text: String(row.text) })
				}
				for (let f of files) {
					if (by_path.size >= files_search_max_files)
						break
					let missing = new Set(terms)
					let matches = []
					for (let { line_no, text } of lines_by_file.get(Number(f.id)) || []) {
						let hay = case_sensitive ? text : text.toLowerCase()
						let present = terms.filter(t => hay.includes(t))
						if (! present.length)
							continue
						for (let t of present)
							missing.delete(t)
						let score = present.length === terms.length ? line_score(text, terms, seq_re, case_sensitive) : 0
						matches.push({ line_number: line_no, line_text: line_preview(text, plain_match_index(text, terms, case_sensitive)), score })
					}
					if (missing.size)
						continue
					// keep the best lines of a huge file, so one file can't exhaust the whole result budget
					if (matches.length > files_search_max_lines_per_file) {
						matches.sort((a, b) => b.score - a.score || a.line_number - b.line_number)
						matches.length = files_search_max_lines_per_file
					}
					by_path.set(String(f.path), matches)
				}
			}
		}
		// files with the exact phrase first, so the strongest matches can't be cut off by the file cap
		if (words.length > 1)
			scan(trigram_query([words.join(' ')]))
		scan(driver.q)
		let results = rank_files(by_path)
		log_debug(`search_lines_in_files: ${Date.now() - start}ms, driver "${driver.t}", checked ${checked.size} files (${scanned_files} after path filter) -> ${results.length} files${has_more ? ' (truncated)' : ''}`)
		return { results, has_more }
	}

	/** Multi-line literal search (the query contains newlines). The index stores lines separately and skips
	 * lines under 3 chars, so it can't match a block itself: the block's rarest line picks candidate files
	 * via the FTS, and the exact block is then confirmed against each file's current contents on disk. */
	search_block(/** @type {string} */ query, /** @type {number} */ limit, /** @type {{include?:string[], exclude?:string[], roots?:string[], case_sensitive?:boolean}} */ filter = {}) {
		let start = Date.now()
		let case_sensitive = !! filter.case_sensitive
		let lines = String(query).slice(0, MAX_QUERY_LEN).replace(/\r\n/g, '\n').split('\n')
		let block_re = block_regex(lines.join('\n'), case_sensitive)
		let counts = [...new Set(lines.map(l => l.trim()))].map(t => ({ t, q: trigram_query([t]) })).filter(c => c.q)
			.map(c => ({ ...c, n: Number(this.db.get('select count(*) as n from (select rowid from line_search_fts_trigram where line_search_fts_trigram match ? limit 5000)', [c.q]).n) }))
		if (! counts.length || counts.some(c => c.n === 0))
			return { results: [], has_more: false }
		let driver = counts.reduce((a, b) => b.n < a.n ? b : a)
		let path_ok = build_path_filter(filter)
		let files = this.db.all('select distinct f.path as path from line_search_fts_trigram fts inner join line l on l.id = fts.rowid inner join file f on f.id = l.file_id where fts.line_search_fts_trigram match ? limit ?', [driver.q, block_search_max_candidates])
			.map(r => String(r.path)).filter(p => path_ok(p))
		/** @type {Map<string, {line_number:number, line_text:string, score:number}[]>} */
		let by_path = new Map()
		let total_matches = 0
		let has_more = files.length >= block_search_max_candidates
		for (let file_path of files) {
			if (total_matches >= limit || Date.now() - start > files_search_budget_ms) {
				has_more = true
				break
			}
			let text
			try {
				text = readFileSync(fs_path(file_path), 'utf8')
			} catch {
				continue // deleted since indexing
			}
			let matches = []
			let line_no = 1
			let counted_to = 0
			block_re.lastIndex = 0
			let m
			while ((m = block_re.exec(text)) !== null && total_matches < limit) {
				if (! m[0].length) {
					block_re.lastIndex++
					continue
				}
				for (let i = text.indexOf('\n', counted_to); i !== -1 && i < m.index; i = text.indexOf('\n', i + 1)) {
					line_no++
					counted_to = i + 1
				}
				let line_end = text.indexOf('\n', m.index)
				let first_line = text.slice(counted_to, line_end === -1 ? text.length : line_end).replace(/\r$/, '')
				matches.push({ line_number: line_no, line_text: line_preview(first_line, m.index - counted_to), score: 3e7 - Math.min(first_line.length, 9999) })
				total_matches++
			}
			if (matches.length)
				by_path.set(file_path, matches)
		}
		let results = rank_files(by_path)
		log_debug(`search_block: ${Date.now() - start}ms, ${lines.length} lines, driver "${driver.t}", ${files.length} candidate files -> ${results.length} files, ${total_matches} matches${has_more ? ' (truncated)' : ''}`)
		return { results, has_more }
	}

	/** Regex variant of search_lines. The caller extracts the pattern's mandatory literal substrings and
	 * passes them as `literals`; they drive an FTS trigram prefilter (AND of phrases) so only candidate
	 * lines are scanned, then each candidate is re-tested against the real RegExp. Requires at least one
	 * literal — patterns without one use the host ripgrep fallback instead. `case_sensitive` is explicit
	 * (the search widget's toggle). */
	search_lines_regex(/** @type {string} */ pattern, /** @type {boolean} */ case_sensitive, /** @type {string[]} */ literals, /** @type {number} */ limit, /** @type {{include?:string[], exclude?:string[], roots?:string[]}} */ filter = {}) {
		let start = Date.now()
		if (! literals.length)
			return { results: [], has_more: false }
		let re
		try {
			re = new RegExp(pattern, case_sensitive ? '' : 'i')
		} catch (e) {
			log_debug('search_lines_regex: invalid pattern ' + String(e))
			return { results: [], has_more: false }
		}
		let fts_query = trigram_query(literals.slice(0, MAX_FTS_TOKENS))
		if (! fts_query)
			return { results: [], has_more: false }
		let path_ok = build_path_filter(filter)
		let has_include = !! (filter.include && filter.include.length)
		let has_exclude = !! (filter.exclude && filter.exclude.length)
		let has_path_filter = has_include || has_exclude
		let sql = 'select f.path as path, l.line_no as line_no, l.text as text from line_search_fts_trigram fts inner join line l on l.id = fts.rowid inner join file f on f.id = l.file_id where fts.line_search_fts_trigram match ?'
		if (has_path_filter) {
			sql += ' and path_ok(f.path)'
			this._search_path_ok = path_ok
		}
		sql += ' limit ?'
		this._search_scan_count = 0
		// Over-fetch: the literal prefilter is necessary but not sufficient (a line can contain the
		// literals yet not match the full pattern), so scan a larger pool than `limit` to still surface up
		// to `limit` real regex matches.
		let scan_cap = limit * 10
		let rows = this.db.all(sql, [fts_query, scan_cap])
		this._search_path_ok = null
		let scanned = this._search_scan_count
		let t_query = Date.now()
		/** @type {Map<string, {line_number:number, line_text:string}[]>} */
		let by_path = new Map()
		let total_matches = 0
		let has_more = false
		for (let row of rows) {
			let text = String(row.text)
			if (! re.test(text))
				continue
			let file_path = String(row.path)
			let matches = by_path.get(file_path)
			if (! matches) {
				matches = []
				by_path.set(file_path, matches)
			}
			matches.push({ line_number: Number(row.line_no), line_text: line_preview(text, re.exec(text)?.index ?? -1) })
			total_matches++
			if (total_matches >= limit) {
				has_more = true
				break
			}
		}
		let results = [...by_path.entries()].map(([path, matches]) => ({ path, matches }))
		log_debug(`search_lines_regex: ${Date.now() - start}ms (sql+fetch ${t_query - start}ms), fetched ${rows.length}/${scan_cap} rows${has_path_filter ? ` (scanned ${scanned})` : ''} -> ${results.length} files, ${total_matches} matches | fts=${fts_query}`)
		return { results, has_more }
	}

	/** Go-to-definition support: lines that contain the exact word, in files where it appears as a whole
	 * word (via the case-preserved word table). Resolved straight from the line index — no file reads. */
	find_definition_lines(/** @type {string} */ word, /** @type {number} */ limit) {
		let like = '%' + word.replace(/[\\%_]/g, ch => '\\' + ch) + '%'
		let rows = this.db.all("select f.path as path, l.line_no as line_no, l.text as text from file_content fc inner join line l on l.file_id = fc.file_id inner join file f on f.id = fc.file_id where fc.word = ? collate nocase and fc.word = ? and l.text like ? escape '\\' limit ?", [word, word, like, limit])
		/** @type {Map<string, {line_number:number, line_text:string}[]>} */
		let by_path = new Map()
		for (let row of rows) {
			let file_path = String(row.path)
			let matches = by_path.get(file_path)
			if (! matches) {
				matches = []
				by_path.set(file_path, matches)
			}
			matches.push({ line_number: Number(row.line_no), line_text: line_preview(String(row.text), String(row.text).indexOf(word)) })
		}
		return { results: [...by_path.entries()].map(([path, matches]) => ({ path, matches })), has_more: false }
	}
}

/** FTS5 query for literal substrings: the AND of their trigrams, each quoted as a string so FTS5 query syntax
 * (`-`, `:`, `.`, `"`) can't break it. Strings under 3 chars add nothing (the re-check enforces them).
 * Returns '' when no string has a trigram. */
function trigram_query(/** @type string[] */ strings) {
	/** @type {Map<string, string>} */
	let grams = new Map()
	for (let s of strings) {
		let chars = Array.from(s.slice(0, MAX_QUERY_LEN))
		for (let i = 0; i + 3 <= chars.length; i++) {
			let g = chars.slice(i, i + 3).join('')
			grams.set(g.toLowerCase(), g)
		}
	}
	let all = [...grams.values()]
	if (all.length > MAX_FTS_TRIGRAMS)
		all = Array.from({ length: MAX_FTS_TRIGRAMS }, (_, i) => /** @type {string} */ (all[Math.floor(i * all.length / MAX_FTS_TRIGRAMS)]))
	return all.map(g => '"' + g.replace(/"/g, '""') + '"').join(' AND ')
}

/** Rebuilds a contentless trigram FTS over `source(id, text)` as detail=none, in batches (each its own
 * transaction, `on_batch` awaited in between), then swaps it in. Queries keep using the old table until the
 * swap; an interrupted run starts over. @returns whether it ran (false: already detail=none, or cancelled) */
async function upgrade_fts_detail_none(/** @type {Db} */ db, /** @type string */ fts, /** @type string */ source, /** @type {(progress:number, took_ms:number)=>Promise<boolean|void>} */ on_batch) {
	if (String(db.get('select sql from sqlite_master where name = ?', [fts])?.sql || '').includes('detail=none'))
		return false
	let tmp = fts + '_new'
	db.exec(`drop table if exists ${tmp}; create virtual table ${tmp} using fts5(text, content='', tokenize='trigram', contentless_delete=1, detail=none)`)
	let max_id = Number(db.get(`select max(id) as m from ${source}`)?.m || 0)
	for (let after = 0; after < max_id;) {
		let t = Date.now()
		let upto = Number(db.get(`select max(id) as m from (select id from ${source} where id > ? order by id limit 200000)`, [after])?.m ?? max_id)
		db.run(`insert into ${tmp}(rowid, text) select id, text from ${source} where id > ? and id <= ?`, [after, upto])
		after = upto
		if (await on_batch(after / max_id, Date.now() - t) === false)
			return false
	}
	// the sync triggers name the fts table; they're recreated as they are once the new table has its name
	let triggers = db.all("select name, sql from sqlite_master where type = 'trigger' and tbl_name = ?", [source]).filter(r => String(r.sql).includes(fts))
	db.exec('begin')
	for (let r of triggers)
		db.exec(`drop trigger ${r.name}`)
	db.exec(`drop table ${fts}; alter table ${tmp} rename to ${fts}`)
	for (let r of triggers)
		db.exec(String(r.sql))
	db.exec('commit')
	return true
}

/** Turns one user-entered "files to include/exclude" token into an array of micromatch globs,
 * approximating VSCode's search behaviour (segment names, filename globs, bare extensions). */
function expand_glob(/** @type string */ token) {
	token = token.trim()
	if (! token)
		return []
	let anchored = false
	if (token.startsWith('./')) {
		token = token.slice(2)
		anchored = true
	} else if (token.startsWith('/')) {
		token = token.slice(1)
		anchored = true
	}
	if (! token)
		return []
	if (token.includes('/')) {
		// A path with a slash matches at any depth like VSCode (`b/c` also matches `a/b/c/d`), unless the
		// user anchored it to the workspace root with a leading `/` or `./`.
		let prefix = anchored ? '' : '**/'
		let base = token.endsWith('/') ? token.slice(0, -1) : token
		return [prefix + base, prefix + base + '/**']
	}
	// no slash: a folder/file segment name and/or a filename glob
	if (token.includes('*'))
		return ['**/' + token]
	let globs = ['**/' + token + '/**', '**/' + token]
	if (token.startsWith('.'))
		// bare extension like ".js" -> match any file ending in it
		globs.push('**/*' + token)
	return globs
}

/** Relevance of a matching line for a plain query; `tier` = 3: the whole query as one run (optional
 * whitespace between terms), 2: all terms in query order, 1: terms present in any order. Within a tier,
 * a tighter span between the terms and a shorter line score higher. */
function line_score(/** @type string */ text, /** @type string[] */ terms, /** @type RegExp */ seq_re, /** @type boolean */ case_sensitive) {
	let hay = case_sensitive ? text : text.toLowerCase()
	let tier = 1
	let span = 0
	if (seq_re.test(text))
		tier = 3
	else {
		let pos = 0
		let start = -1
		for (let term of terms) {
			let idx = hay.indexOf(term, pos)
			if (idx === -1) {
				start = -1
				break
			}
			if (start === -1)
				start = idx
			pos = idx + term.length
		}
		if (start !== -1) {
			tier = 2
			span = pos - start
		} else {
			let firsts = terms.map(t => hay.indexOf(t))
			span = Math.max(...firsts) - Math.min(...firsts)
		}
	}
	return tier * 1e7 - Math.min(span, 9999) * 100 - Math.min(text.length, 9999)
}

/** Orders files by: best line tier, then how many lines hit that tier, then the best line's score, then
 * how early in the file it appears. Matches within a file stay in line order. */
function rank_files(/** @type {Map<string, {line_number:number, line_text:string, score:number}[]>} */ by_path) {
	let ranked = [...by_path.entries()].map(([path, matches]) => {
		matches.sort((a, b) => a.line_number - b.line_number)
		let best = Math.max(...matches.map(m => m.score))
		let best_tier = Math.ceil(best / 1e7) // penalties stay < 1e7, so this recovers the tier
		let in_tier = matches.filter(m => Math.ceil(m.score / 1e7) === best_tier)
		let first_line = Math.min(...in_tier.map(m => m.line_number))
		return { path, matches, best, best_tier, n: in_tier.length, first_line }
	})
	ranked.sort((a, b) => b.best_tier - a.best_tier || b.n - a.n || b.best - a.best || a.first_line - b.first_line)
	return ranked.map(({ path, matches }) => ({ path, matches }))
}

function relativize(/** @type string */ p, /** @type {string[]|undefined} */ roots) {
	let best = ''
	for (let root of roots || [])
		if ((p === root || p.startsWith(root + '/')) && root.length > best.length)
			best = root
	if (best)
		return p.slice(best.length + 1)
	let idx = p.lastIndexOf('/')
	return idx === -1 ? p : p.slice(idx + 1)
}

/** Builds a per-path predicate from the include/exclude/roots globs (approximating VSCode's
 * "files to include/exclude"). Returns a function that is true when the path should be kept. */
function build_path_filter(/** @type {{include?:string[], exclude?:string[], roots?:string[]}} */ { include, exclude, roots } = {}) {
	let include_globs = (include || []).flatMap(expand_glob)
	let exclude_globs = (exclude || []).flatMap(expand_glob)
	if (! include_globs.length && ! exclude_globs.length)
		return () => true
	// isMatch() recompiles the globs on every call (~50x slower); this runs once per FTS hit, so precompile
	let inc = include_globs.map(g => micromatch.matcher(g, { dot: true }))
	let exc = exclude_globs.map(g => micromatch.matcher(g, { dot: true }))
	let is_included = (/** @type string */ rel) => ! inc.length || inc.some(m => m(rel))
	let is_excluded = (/** @type string */ rel) => exc.some(m => m(rel))
	/** @type {Map<string, boolean>} */
	let cache = new Map() // many hits share a file
	return (/** @type string */ p) => {
		let ok = cache.get(p)
		if (ok === undefined) {
			let rel = relativize(p, roots)
			ok = is_included(rel) && ! is_excluded(rel)
			cache.set(p, ok)
		}
		return ok
	}
}

// shared with the VCS history index (vcs-history.js) so both rank and filter identically
module.exports.Db = Db
module.exports.trigram_query = trigram_query
module.exports.upgrade_fts_detail_none = upgrade_fts_detail_none
module.exports.build_path_filter = build_path_filter
module.exports.line_score = line_score
module.exports.rank_files = rank_files
module.exports.MAX_QUERY_LEN = MAX_QUERY_LEN
module.exports.MAX_FTS_TOKENS = MAX_FTS_TOKENS
