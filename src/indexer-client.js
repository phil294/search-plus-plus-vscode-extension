const { Worker } = require('worker_threads')
const { existsSync } = require('fs')
const { host_write, log_debug } = require('./log')

// Methods with no side effects: once the parallel read-only reader worker is up these are routed to it,
// so they run concurrently with a long index write on the writer instead of queuing behind it.
const READ_METHODS = new Set(['all_meta_docs', 'recent_files', 'search_block', 'picker_default_order', 'search_lines_in_files', 'autocomplete_word', 'find_paths_by_word', 'find_paths_fuzzy', 'search_lines', 'search_lines_regex', 'find_definition_lines'])
// git history reads get their own reader worker: queries on one worker run strictly one after another
const HISTORY_METHODS = new Set(['history_search_lines', 'history_search_lines_regex', 'history_search_commits', 'history_find_deleted_paths', 'history_commit_info'])

/** @typedef {import('./vcs-history').VcsInfo} VcsInfo */
/** @typedef {{active:boolean, step:number, steps:number, phase:string, repo:string, done:number, total:number, started_at:number, started_done:number, commits_done:number, commits_total:number, db_size:number}} VcsProgress */

/** @typedef {{worker:import('worker_threads').Worker, pending:Map<number,{resolve:(v:any)=>void, reject:(e:any)=>void}>, terminating?:boolean}} RpcWorker */

/** Extension-host side proxy around the indexing worker threads (a read-write 'writer' and a read-only
 * 'reader'). Writes + control go to the writer, reads to the reader when it's up. Also forwards the
 * workers' log and progress messages to the host. */
class IndexerClient {
	constructor(/** @type import('vscode').ExtensionContext */ context, /** @type {{storage_path:string, verbose:boolean, on_progress:(n:number|null)=>any, on_index_start?:(files:number)=>any, on_vcs_progress?:(p:VcsProgress)=>any, on_vcs_start?:(p:{remaining:number, remaining_branches:number, total:number})=>any, index_params?:{max_index_size?:number, max_avg_line_length?:number}}} */ { storage_path, verbose, on_progress, on_index_start, on_vcs_progress, on_vcs_start, index_params }) {
		this.on_progress = on_progress
		this.on_index_start = on_index_start
		this.on_vcs_progress = on_vcs_progress
		this.on_vcs_start = on_vcs_start
		this._id = 0
		// In development the sources ship as-is (src/worker.js). In a packaged build, src/ is
		// stripped and the worker is bundled to the extension root as worker.js (see release.sh).
		let worker_path = context.asAbsolutePath('src/worker.js')
		if (! existsSync(worker_path))
			worker_path = context.asAbsolutePath('worker.js')
		this._worker_path = worker_path
		let vcs_worker_path = context.asAbsolutePath('src/vcs-worker.js')
		if (! existsSync(vcs_worker_path))
			vcs_worker_path = context.asAbsolutePath('vcs-worker.js')
		this._vcs_worker_path = vcs_worker_path
		/** @type {RpcWorker|null} git history indexer, spawned on demand */
		this._vcs = null
		this._worker_data = { storage_path, verbose, index_params }
		// The writer owns all mutations + its read-write connection. The read-only reader is spawned once
		// the writer reports ready (db + schema exist); until then (and if it dies) reads fall back to the
		// writer, so behaviour is never worse than the single-worker setup.
		this._writer = this._spawn('writer')
		/** @type {RpcWorker|null} */
		this._reader = null
		this._reader_ready = false
		/** @type {RpcWorker|null} */
		this._history_reader = null
		this._history_reader_ready = false
	}

	/** @param {'writer'|'reader'|'history_reader'|'vcs'} role @returns {RpcWorker} */
	_spawn(role) {
		let worker = new Worker(role === 'vcs' ? this._vcs_worker_path : this._worker_path, { workerData: { ...this._worker_data, role } })
		/** @type {RpcWorker} */
		let wrapper = { worker, pending: new Map() }
		worker.on('message', (/** @type any */ msg) => this._on_message(msg, wrapper, role))
		worker.on('error', (/** @type any */ err) => host_write('error', [`Indexing ${role} worker error`, String(err?.stack || err)]))
		worker.on('exit', (/** @type number */ code) => {
			if (role === 'reader') { // reads fall back to the writer; don't auto-respawn
				this._reader = null
				this._reader_ready = false
			}
			if (role === 'history_reader') {
				this._history_reader = null
				this._history_reader_ready = false
			}
			if (role === 'vcs' && this._vcs === wrapper)
				this._vcs = null
			if (code !== 0 && ! wrapper.terminating)
				host_write('error', [`Indexing ${role} worker stopped unexpectedly (exit code ${code})`])
		})
		return wrapper
	}

	_on_message(/** @type any */ msg, /** @type RpcWorker */ wrapper, /** @type {'writer'|'reader'|'history_reader'|'vcs'} */ role) {
		if (! msg)
			return
		if (msg.type === 'rpc-reply') {
			let pending = wrapper.pending.get(msg.id)
			if (! pending)
				return
			wrapper.pending.delete(msg.id)
			if (msg.error)
				pending.reject(new Error(msg.error))
			else
				pending.resolve(msg.result)
		} else if (msg.type === 'ready') {
			if (role === 'writer' && ! this._reader) {
				this._reader = this._spawn('reader') // writer's db + schema exist; bring up the parallel readers
				this._history_reader = this._spawn('history_reader')
			} else if (role === 'reader')
				this._reader_ready = true
			else if (role === 'history_reader')
				this._history_reader_ready = true
		} else if (msg.type === 'progress')
			this.on_progress?.(msg.value)
		else if (msg.type === 'index_start')
			this.on_index_start?.(msg.files)
		else if (msg.type === 'vcs_progress')
			this.on_vcs_progress?.(msg)
		else if (msg.type === 'vcs_start')
			this.on_vcs_start?.(msg)
		else if (msg.type === 'log')
			host_write(msg.level, msg.args)
	}

	/** @param {RpcWorker} target */
	_call_on(target, /** @type string */ method, /** @type any[] */ args) {
		let id = ++this._id
		let start = Date.now()
		return new Promise((resolve, reject) => {
			target.pending.set(id, {
				resolve: (/** @type any */ v) => { log_debug(`rpc ${method} took ${Date.now() - start}ms`); resolve(v) },
				reject: (/** @type any */ e) => { log_debug(`rpc ${method} failed after ${Date.now() - start}ms`); reject(e) },
			})
			target.worker.postMessage({ type: 'rpc', id, method, args })
		})
	}

	call(/** @type string */ method, /** @type any[] */ ...args) {
		let target = HISTORY_METHODS.has(method) && this._history_reader && this._history_reader_ready
			? this._history_reader
			: (READ_METHODS.has(method) || HISTORY_METHODS.has(method)) && this._reader && this._reader_ready ? this._reader : this._writer
		return this._call_on(target, method, args)
	}

	sync_files(/** @type import('./indexer').FileMeta[] */ metas) {
		return this.call('sync_files', metas)
	}

	index_files(/** @type import('./indexer').FileMeta[] */ metas) {
		return this.call('index_files', metas)
	}

	delete_paths(/** @type string[] */ paths) {
		return this.call('delete_paths', paths)
	}

	all_meta_docs() {
		return /** @type {Promise<import('./indexer').IndexDoc[]>} */ (this.call('all_meta_docs')) // eslint-disable-line no-extra-parens
	}

	recent_files(/** @type number */ limit, /** @type boolean */ include_ignored) {
		return /** @type {Promise<{path:string, mtime:number}[]>} */ (this.call('recent_files', limit, include_ignored)) // eslint-disable-line no-extra-parens
	}

	picker_default_order(/** @type number */ limit) {
		return /** @type {Promise<string[]>} */ (this.call('picker_default_order', limit)) // eslint-disable-line no-extra-parens
	}

	autocomplete_word(/** @type string */ word, /** @type number */ limit) {
		return /** @type {Promise<string[]>} */ (this.call('autocomplete_word', word, limit)) // eslint-disable-line no-extra-parens
	}

	find_paths_by_word(/** @type string */ word, /** @type number */ limit) {
		return /** @type {Promise<string[]>} */ (this.call('find_paths_by_word', word, limit)) // eslint-disable-line no-extra-parens
	}

	find_paths_fuzzy(/** @type string[] */ tokens, /** @type number */ limit) {
		return /** @type {Promise<{path:string, mtime:number}[]>} */ (this.call('find_paths_fuzzy', tokens, limit)) // eslint-disable-line no-extra-parens
	}

	/** Substring search over the line index: matching lines with file path, line number and preview,
	 * resolved entirely from the DB (no file reads). Files come ranked by relevance (see rank_files). */
	search_lines(/** @type string */ word, /** @type number */ limit, /** @type {{include?:string[], exclude?:string[], roots?:string[], case_sensitive?:boolean}} */ filter = {}) {
		return /** @type {Promise<{results:{path:string, matches:{line_number:number, line_text:string, score?:number}[]}[], has_more:boolean}>} */ (this.call('search_lines', word, limit, filter)) // eslint-disable-line no-extra-parens
	}

	/** Like search_lines, but every term only has to occur somewhere in the file. */
	search_lines_in_files(/** @type string */ word, /** @type {{include?:string[], exclude?:string[], roots?:string[], case_sensitive?:boolean}} */ filter = {}) {
		return /** @type {Promise<{results:{path:string, matches:{line_number:number, line_text:string, score?:number}[]}[], has_more:boolean}>} */ (this.call('search_lines_in_files', word, filter)) // eslint-disable-line no-extra-parens
	}

	/** Multi-line literal search (query contains newlines); each match is reported at its first line. */
	search_block(/** @type string */ query, /** @type number */ limit, /** @type {{include?:string[], exclude?:string[], roots?:string[], case_sensitive?:boolean}} */ filter = {}) {
		return /** @type {Promise<{results:{path:string, matches:{line_number:number, line_text:string, score?:number}[]}[], has_more:boolean}>} */ (this.call('search_block', query, limit, filter)) // eslint-disable-line no-extra-parens
	}

	/** Regex substring search: the pattern's mandatory literals drive an FTS prefilter, then each
	 * candidate line is re-tested against the real RegExp. Requires at least one literal. */
	search_lines_regex(/** @type string */ pattern, /** @type boolean */ case_sensitive, /** @type string[] */ literals, /** @type number */ limit, /** @type {{include?:string[], exclude?:string[], roots?:string[]}} */ filter = {}) {
		return /** @type {Promise<{results:{path:string, matches:{line_number:number, line_text:string}[]}[], has_more:boolean}>} */ (this.call('search_lines_regex', pattern, case_sensitive, literals, limit, filter)) // eslint-disable-line no-extra-parens
	}

	find_definition_lines(/** @type string */ word, /** @type number */ limit) {
		return /** @type {Promise<{results:{path:string, matches:{line_number:number, line_text:string}[]}[], has_more:boolean}>} */ (this.call('find_definition_lines', word, limit)) // eslint-disable-line no-extra-parens
	}

	set_verbose(/** @type boolean */ v) {
		this._worker_data.verbose = v // so a later-spawned reader starts with the right verbosity
		let calls = [this._call_on(this._writer, 'set_verbose', [v])]
		if (this._reader)
			calls.push(this._call_on(this._reader, 'set_verbose', [v]))
		if (this._history_reader)
			calls.push(this._call_on(this._history_reader, 'set_verbose', [v]))
		if (this._vcs)
			calls.push(this._call_on(this._vcs, 'set_verbose', [v]))
		return Promise.all(calls)
	}

	set_index_params(/** @type {{max_index_size?:number, max_avg_line_length?:number}} */ params) {
		return this.call('set_index_params', params)
	}

	/** Abort the worker's in-flight (re)index at the next sub-batch boundary. Bypasses the write chain so
	 * it lands immediately; committed work persists and the next sync re-diffs what's left. */
	cancel_indexing() {
		return this.call('cancel_indexing')
	}

	clear_index() {
		return this.call('clear_index')
	}

	/** Starts (or re-runs) the background git history indexing for these repos (one per git dir). */
	vcs_sync(/** @type {{git_dir:string, root:string, cwd:string}[]} */ repos) {
		this._vcs ||= this._spawn('vcs')
		return this._call_on(this._vcs, 'sync', [repos])
	}

	vcs_set_paused(/** @type boolean */ paused) {
		return this._vcs ? this._call_on(this._vcs, 'set_paused', [paused]) : Promise.resolve()
	}

	/** Stops git history indexing for good (setting disabled); progress so far stays in the history db. */
	async vcs_stop() {
		let vcs = this._vcs
		if (! vcs)
			return
		this._vcs = null
		await this._call_on(vcs, 'cancel', []).catch(() => {})
		vcs.terminating = true
		await vcs.worker.terminate()
	}

	/** @returns {Promise<{results:{path:string, matches:{line_number:number, line_text:string, score?:number, vcs:VcsInfo}[]}[], has_more:boolean}>} */
	history_search_lines(/** @type string */ word, /** @type number */ limit, /** @type {{include?:string[], exclude?:string[], roots?:string[], case_sensitive?:boolean}} */ filter = {}) {
		return this.call('history_search_lines', word, limit, filter)
	}

	/** @returns {Promise<{results:{path:string, matches:{line_number:number, line_text:string, score?:number, vcs:VcsInfo}[]}[], has_more:boolean}>} */
	history_search_lines_regex(/** @type string */ pattern, /** @type boolean */ case_sensitive, /** @type string[] */ literals, /** @type number */ limit, /** @type {{include?:string[], exclude?:string[], roots?:string[]}} */ filter = {}) {
		return this.call('history_search_lines_regex', pattern, case_sensitive, literals, limit, filter)
	}

	/** @returns {Promise<{hash:string, kind:number, author:string, date:number, subject:string, ref:string|null, git_dir:string, root:string, matches:{line_number:number, line_text:string}[]}[]>} */
	history_search_commits(/** @type string */ query, /** @type number */ limit, /** @type {{case_sensitive?:boolean, regex?:boolean, literals?:string[], roots?:string[]}} */ opts = {}) {
		return this.call('history_search_commits', query, limit, opts)
	}

	/** @returns {Promise<{path:string, vcs:VcsInfo}[]>} */
	history_find_deleted_paths(/** @type string[] */ tokens, /** @type number */ limit, /** @type {string[]|undefined} */ roots = undefined) {
		return this.call('history_find_deleted_paths', tokens, limit, roots)
	}

	/** @returns {Promise<any>} */
	history_commit_info(/** @type string */ git_dir, /** @type string */ hash) {
		return this.call('history_commit_info', git_dir, hash)
	}

	dispose() {
		let ps = [this._writer.worker.terminate()]
		if (this._reader)
			ps.push(this._reader.worker.terminate())
		if (this._history_reader)
			ps.push(this._history_reader.worker.terminate())
		if (this._vcs) {
			this._vcs.terminating = true
			ps.push(this._vcs.worker.terminate())
		}
		return Promise.all(ps)
	}
}

module.exports.IndexerClient = IndexerClient
