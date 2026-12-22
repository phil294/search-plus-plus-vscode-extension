let vscode = require('vscode')
let { debounce, sleep, extract_required_literals, line_preview, plain_match_index, block_regex } = require('./util')
const { makeRe } = require('micromatch')
const { stat } = require('fs/promises')
const { log_debug, log_info, log_error, log_warn, set_verbose } = require('./log')
const { IndexerClient } = require('./indexer-client')
const { EXT_ID, word_split_regex } = require('./global')
const { find_files, find_indexed_paths, ripgrep_search_lines } = require('./find-files')
const { show_file_picker, show_recently_modified, mark_file_list_stale, prefetch_default_order } = require('./file-picker')
const { load_icon_mapping, icon_file_name } = require('./file-icons')
const { RecencyStore } = require('./recency')
const { readFileSync, statSync } = require('fs')
const { execFile } = require('child_process')
const path = require('path')
const { VCS_SCHEME, short_hash, format_date, vcs_label, revision_uri, revision_language, commit_uri } = require('./vcs-ui')
const { KIND_STASH, KIND_BRANCH } = require('./vcs-history')
const { register_vcs_actions, render_changed_files, gitlens_available, report_git_error } = require('./vcs-actions')

/** @typedef {import('./indexer').IndexDoc} IndexDoc */
/** @typedef {import('./indexer').FileMeta} FileMeta */
/** @typedef {{query:string, include?:string, exclude?:string, case_sensitive?:boolean, regex?:boolean, file_scope?:boolean}} SearchParams */

/** Scans the in-memory text of open editors the on-disk index can't cover — untitled buffers, files with
 * unsaved changes, and files opened from outside the workspace — so search results include them like the
 * built-in search. Returns results shaped like search_lines; each carries `uri` so the webview can reopen
 * untitled/out-of-workspace docs. */
function scan_open_documents(/** @type string */ query, /** @type {{regex:boolean, file_scope:boolean, case_sensitive:boolean, roots:string[], limit:number}} */ { regex, file_scope, case_sensitive, roots, limit }) {
	let q = query.trim()
	if (! q)
		return []
	let tokens = (case_sensitive ? q : q.toLowerCase()).split(/\s+/).filter(Boolean)
	let re = null
	if (regex)
		try {
			re = new RegExp(q, case_sensitive ? '' : 'i')
		} catch {
			return []
		}
	let block_re = ! regex && query.includes('\n') ? block_regex(query, case_sensitive) : null
	let in_workspace = (/** @type string */ p) => roots.some(r => p === r || p.startsWith(r + '/'))
	let results = []
	let total = 0
	for (let doc of vscode.workspace.textDocuments) {
		if (total >= limit)
			break
		let scheme = doc.uri.scheme
		if (scheme !== 'file' && scheme !== 'untitled')
			continue
		// The index already covers saved, in-workspace files; keep only what it can't see.
		if (scheme === 'file' && ! doc.isDirty && in_workspace(doc.uri.path))
			continue
		let lines = doc.getText().split(/\r?\n/)
		if (file_scope) {
			let whole = case_sensitive ? doc.getText() : doc.getText().toLowerCase()
			if (! tokens.every(t => whole.includes(t)))
				continue
		}
		let matches = []
		if (block_re) {
			let text = doc.getText()
			block_re.lastIndex = 0
			let m
			while (total < limit && (m = block_re.exec(text)) !== null) {
				let pos = doc.positionAt(m.index)
				matches.push({ line_number: pos.line + 1, line_text: line_preview(doc.lineAt(pos.line).text, pos.character) })
				total++
			}
		} else
			for (let i = 0; i < lines.length && total < limit; i++) {
				let line = lines[i] || ''
				let hay = case_sensitive ? line : line.toLowerCase()
				let hit = re ? re.test(line) : file_scope ? tokens.some(t => hay.includes(t)) : tokens.every(t => hay.includes(t))
				if (! hit)
					continue
				matches.push({ line_number: i + 1, line_text: line_preview(line, re ? re.exec(line)?.index ?? -1 : plain_match_index(line, tokens, case_sensitive)) })
				total++
			}
		if (matches.length)
			results.push({ path: doc.uri.path, uri: doc.uri.toString(), matches })
	}
	return results
}

/** All matches of `search` in `doc` (like the built-in search highlights), plus the match to select on
 * `target_line` (-1 = none). Plain queries only highlight lines that match as a whole (ALL terms, or ANY
 * with file scope), so stray single terms elsewhere don't light up. */
function compute_highlights(/** @type {vscode.TextDocument} */ doc, /** @type {SearchParams|null} */ search, /** @type number */ target_line) {
	/** @type {vscode.Range[]} */
	let ranges = []
	/** @type {vscode.Range|null} */
	let selection = null
	let q = (search?.query || '').trim()
	let case_sensitive = !! search?.case_sensitive
	if (! q)
		return { ranges, selection }
	if (! search?.regex && q.includes('\n')) {
		let full = doc.getText()
		let block_re = block_regex(search?.query || '', case_sensitive)
		let m
		while ((m = block_re.exec(full)) !== null && m[0].length) {
			let range = new vscode.Range(doc.positionAt(m.index), doc.positionAt(m.index + m[0].length))
			ranges.push(range)
			if (! selection && range.start.line === target_line)
				selection = range
		}
	} else if (search?.regex) {
		let re = null
		try {
			re = new RegExp(q, case_sensitive ? 'g' : 'gi')
		} catch {
			return { ranges, selection } // invalid regex: no highlight
		}
		let full = doc.getText()
		let m
		while ((m = re.exec(full)) !== null) {
			if (m.index === re.lastIndex)
				re.lastIndex++ // don't loop forever on a zero-width match
			if (! m[0].length)
				continue
			let range = new vscode.Range(doc.positionAt(m.index), doc.positionAt(m.index + m[0].length))
			ranges.push(range)
			if (! selection && range.start.line === target_line)
				selection = range
			if (ranges.length > 100000)
				break
		}
	} else {
		let terms = q.split(/\s+/).filter(Boolean).map(t => case_sensitive ? t : t.toLowerCase())
		// Prefer the whole query as one run (terms in order, optional whitespace between); fall back to per-term.
		let seq_re = new RegExp(terms.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*'), case_sensitive ? 'g' : 'gi')
		for (let ln = 0; ln < doc.lineCount; ln++) {
			let text = doc.lineAt(ln).text
			let hay = case_sensitive ? text : text.toLowerCase()
			if (! (search?.file_scope ? terms.some(t => hay.includes(t)) : terms.every(t => hay.includes(t))))
				continue
			let seq = [...text.matchAll(seq_re)]
			/** @type {vscode.Range[]} */
			let line_ranges = []
			if (seq.length)
				line_ranges = seq.map(m => new vscode.Range(ln, m.index, ln, m.index + m[0].length))
			else
				for (let term of terms)
					for (let idx = hay.indexOf(term); idx !== -1; idx = hay.indexOf(term, idx + term.length))
						line_ranges.push(new vscode.Range(ln, idx, ln, idx + term.length))
			if (ln === target_line && line_ranges.length)
				// the sequential match, else the leftmost term
				selection = seq.length ? line_ranges[0] || null : line_ranges.reduce((a, b) => b.start.character < a.start.character ? b : a)
			ranges.push(...line_ranges)
		}
	}
	return { ranges, selection }
}

// Shortest word prefix we run word-autocomplete for. Below this, a `prefix*` index scan matches a huge
// slice of the vocabulary (slow, blocks the single worker thread) while being barely useful.
const min_completion_prefix_length = 3

// Up-front duration estimates: if a (re)index is expected to take longer than long_task_notice_ms, the
// user gets a notice. Per-file from the README's ~5ms; per-commit measured on gastronovi with 0.5x throttling
// (2.15s per 50-commit batch; navi's lighter commits ~half that), per-branch scaled from navi's 3x-sleep run.
const index_ms_per_file_estimate = 5
const vcs_ms_per_commit_estimate = 45
const vcs_ms_per_branch_estimate = 1000
const long_task_notice_ms = 5 * 60 * 1000

function format_duration(/** @type number */ ms) {
	let s = Math.max(0, Math.round(ms / 1000))
	if (s < 60)
		return s + 's'
	let m = Math.floor(s / 60)
	if (m < 60)
		return `${m}m ${s % 60}s`
	return `${Math.floor(m / 60)}h ${m % 60}m`
}

function format_bytes(/** @type number */ b) {
	return b >= 1073741824 ? (b / 1073741824).toFixed(2) + ' GiB' : (b / 1048576).toFixed(1) + ' MiB'
}

/** size of a db file incl. its WAL; 0 if missing */
function file_size(/** @type string */ p) {
	let size = 0
	for (let suffix of ['', '-wal'])
		try {
			size += statSync(p + suffix).size
		} catch {}
	return size
}

/** Progress rate over the last few minutes only, so a pause (e.g. a suspended VM) doesn't skew estimates forever. */
function recent_rate(window_ms = 5 * 60 * 1000) {
	/** @type {{t:number, done:number}[]} */
	let samples = []
	return {
		add(/** @type number */ done) {
			let now = Date.now()
			if (done < (samples.at(-1)?.done ?? 0)) // new step / restart
				samples = []
			samples.push({ t: now, done })
			while (samples.length > 1 && now - (samples[0]?.t ?? now) > window_ms)
				samples.shift()
		},
		reset() {
			samples = []
		},
		/** units per ms; 0 while there's too little recent progress to tell */
		get() {
			let first = samples[0]
			let last = samples.at(-1)
			if (! first || ! last || last.t - first.t < 15000 || last.done <= first.done)
				return 0
			return (last.done - first.done) / (last.t - first.t)
		},
	}
}

/** Throttled status bar text/tooltip: every update re-renders an open hover, which flashes. `set` applies the
 * text at most every `text_ms` and the (lazily built) tooltip at most every `tooltip_ms`; `now` applies at once. */
function throttled_status(/** @type {vscode.StatusBarItem} */ item, text_ms = 2000, tooltip_ms = 10000) {
	let pending_text = ''
	/** @type {(() => string)|null} */
	let tooltip_fn = null
	let last_text_at = 0
	let last_tooltip_at = 0
	/** @type {ReturnType<typeof setTimeout>|null} */
	let timer = null
	let apply = () => {
		timer = null
		let now = Date.now()
		last_text_at = now
		if (item.text !== pending_text)
			item.text = pending_text
		if (tooltip_fn && now - last_tooltip_at >= tooltip_ms) {
			last_tooltip_at = now
			let tooltip = tooltip_fn()
			if (item.tooltip !== tooltip)
				item.tooltip = tooltip
		}
	}
	let cancel = () => {
		if (timer)
			clearTimeout(timer)
		timer = null
	}
	return {
		set(/** @type string */ text, /** @type {(() => string)|null} */ tooltip = null) {
			pending_text = text
			tooltip_fn = tooltip
			timer ??= setTimeout(apply, Math.max(0, last_text_at + text_ms - Date.now()))
		},
		now(/** @type string */ text, /** @type {(() => string)|null} */ tooltip = null) {
			cancel()
			pending_text = text
			tooltip_fn = tooltip
			last_tooltip_at = 0
			apply()
		},
		cancel,
	}
}

process.on('unhandledRejection', (/** @type any */ err) => {
	// Process-global: VS Code runs all extensions in one host, so this also catches rejections from
	// other extensions (e.g. the built-in Git extension's IsInSubmodule errors). Those never touch our
	// worker-thread indexing, so only surface rejections whose stack points at our own code.
	if (typeof err?.stack !== 'string' || ! err.stack.includes(__dirname))
		return log_debug('ignoring unrelated unhandledRejection', err?.gitErrorCode || err?.message || err)
	log_error('unhandledRejection-handler', err)
	log_error(err.message || JSON.stringify(err))
})

module.exports.activate = async (/** @type vscode.ExtensionContext */context) => {
	log_debug('extension activate')
	load_icon_mapping(context.extensionUri)
	if (! vscode.workspace.workspaceFolders || ! context.storageUri) {
		log_debug('no folder opened, aborting')
		// No workspace present. Once the user switches, all extension
		// will be restarted automatically, so we can simply abort here TODO: verify
		return
	}

	let initial_verbose = !! vscode.workspace.getConfiguration().get('search++.verboseLogging')
	set_verbose(initial_verbose)

	// Index-shaping settings read on the host and forwarded to the worker (at spawn + on change).
	let get_index_params = () => {
		let cfg = vscode.workspace.getConfiguration()
		return {
			max_index_size: Number(cfg.get('search++.maxIndexSizeMb') ?? 20) * 1024 * 1024,
			max_avg_line_length: Number(cfg.get('search++.maxAverageLineLength') ?? 300),
		}
	}

	// assigned once the git history section below has set up its status bar (worker messages arrive later)
	/** @type {(p:import('./indexer-client').VcsProgress)=>void} */
	let on_vcs_progress = () => {}
	/** @type {(p:{remaining:number, remaining_branches:number, total:number})=>void} */
	let on_vcs_start = () => {}
	let on_vcs_setting_changed = () => {}
	let main_db_path = path.join(context.storageUri.fsPath, 'index', 'index6.db')

	let indexer_client = new IndexerClient(context, {
		storage_path: context.storageUri.fsPath,
		verbose: initial_verbose,
		index_params: get_index_params(),
		on_progress: (/** @type number? */ p) => on_index_queue_progress(p),
		on_index_start: (/** @type number */ files) => on_index_start(files),
		on_vcs_progress: (/** @type {import('./indexer-client').VcsProgress} */ p) => on_vcs_progress(p),
		on_vcs_start: (/** @type {{remaining:number, remaining_branches:number, total:number}} */ p) => on_vcs_start(p),
	})
	context.subscriptions.push({ dispose: () => indexer_client.dispose() })

	let recency = new RecencyStore(context.globalState)
	let remember_open = (/** @type vscode.TextEditor | undefined */ editor) => {
		if (editor?.document.uri.scheme === 'file')
			recency.touch(editor.document.uri.path)
	}
	remember_open(vscode.window.activeTextEditor)
	context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(remember_open))

	let update_verbose = () => {
		let verbose = !! vscode.workspace.getConfiguration().get('search++.verboseLogging')
		set_verbose(verbose)
		indexer_client.set_verbose(verbose).catch((/** @type any */ e) => log_error('set_verbose failed', e))
	}

	// Like VS Code: files.exclude / search.exclude hide files everywhere (also quick open), while
	// files.watcherExclude only means "don't watch": such files stay in the file picker but are name-only (not
	// text-searched, not watched). search++.watcherExclude is the final override of both, e.g. `false` there
	// un-excludes a pattern; a `false` in files.exclude / search.exclude also un-excludes a watcher pattern.
	const exclude_config_keys = ['files.watcherExclude', 'files.exclude', 'search.exclude', 'search++.watcherExclude']
	let config_obj = (/** @type string */ key) => /** @type {Record<string, boolean>} */ (vscode.workspace.getConfiguration().get(key) || {}) // eslint-disable-line no-extra-parens
	let only_false = (/** @type {Record<string, boolean>} */ obj) => Object.fromEntries(Object.entries(obj).filter(e => e[1] === false))
	let true_keys = (/** @type {Record<string, boolean>} */ obj) => Object.entries(obj).filter(e => e[1]).map(e => e[0])

	/** Globs of files not listed at all. gitignored patterns are not part of this. Result is cached (rebuilt from
	 * config on every call is wasteful when the file watcher calls this per event during a branch-switch storm);
	 * invalidated whenever an exclude-related setting changes. */
	/** @type {string[]|null} */
	let exclude_patterns_cache = null
	let get_exclude_patterns = () => {
		if (exclude_patterns_cache)
			return exclude_patterns_cache
		/** @type {Record<string,boolean>} */
		let default_excludes = {
			// default values for search, files and files watcher exclude, not present in the queried config objs below (TODO: or are they?)
			'**/.DS_Store': true, '**/.git': true, '**/.git/objects/**': true, '**/.git/subtree-cache/**': true, '**/.hg': true, '**/.hg/store/**': true, '**/.svn': true, '**/*.code-search': true, '**/bower_components': true, '**/CVS': true, '**/node_modules': true, '**/node_modules/*/**': true, '**/Thumbs.db': true,
			// custom stuff which we'll never care for
			'**/.git/**': true,
		}
		// settings in the wrong format are silently ignored by Object.assign
		exclude_patterns_cache = true_keys(Object.assign({}, default_excludes, config_obj('files.exclude'), config_obj('search.exclude'), only_false(config_obj('search++.watcherExclude'))))
		return exclude_patterns_cache
	}
	/** Globs of files listed name-only: in the file picker, but not text-searched (watcher excludes). */
	/** @type {string[]|null} */
	let name_only_patterns_cache = null
	let get_name_only_patterns = () => {
		name_only_patterns_cache ??= true_keys(Object.assign({}, config_obj('files.watcherExclude'), only_false(config_obj('files.exclude')), only_false(config_obj('search.exclude')), config_obj('search++.watcherExclude')))
		return name_only_patterns_cache
	}
	/** Globs keeping files out of text search: both of the above. */
	let get_content_exclude_patterns = () => [...get_exclude_patterns(), ...get_name_only_patterns()]
	// Precompiled exclude matchers for the per-event watcher hot path. `micromatch.isMatch(p, globs)` is
	// ~50x slower than testing prebuilt RegExps (it re-derives matchers each call), which is what made
	// the watcher storm block the host for seconds. Rebuilt lazily whenever the pattern caches are cleared.
	let to_regexps = (/** @type string[] */ globs) => globs.map(g => makeRe(g)).filter((/** @type {RegExp|false} */ re) => !! re)
	/** @type {RegExp[]|null} */
	let exclude_regexps_cache = null
	/** @type {RegExp[]|null} */
	let name_only_regexps_cache = null
	let is_path_excluded = (/** @type string */ p) => {
		exclude_regexps_cache ??= to_regexps(get_exclude_patterns())
		return exclude_regexps_cache.some(re => re.test(p))
	}
	let is_content_excluded = (/** @type string */ p) => {
		name_only_regexps_cache ??= to_regexps(get_name_only_patterns())
		return is_path_excluded(p) || name_only_regexps_cache.some(re => re.test(p))
	}

	let uri_to_file_meta = async (/** @type vscode.Uri */ uri, /** @type boolean */ index_content = true) => {
		let file_stat = await stat(uri.fsPath)
		// TODO: eslint comment not required?
		return /** @type FileMeta */ ({ // eslint-disable-line no-extra-parens
			path: uri.path,
			size: file_stat.size,
			mtime: Math.round(file_stat.mtimeMs / 1000),
			index_content,
		})
	}

	const gitignore_filenames = ['.gitignore', '.rignore', '.ignore']

	// Paths that are gitignored: shown in the file picker but recorded name-only, so the incremental
	// watcher never content-indexes them. Both refreshed on every full scan, and extended lazily on the
	// watcher path when previously-unseen files show up.
	/** @type {Set<string>} */
	let indexed_paths = new Set()
	/** @type {Set<string>} */
	let name_only_paths = new Set()

	let on_index_queue_progress = (/** @type number? */ p) => {
		if (p == null) {
			index_status.phase = ''
			main_status.now('')
			return
		}
		index_status.progress = p
		index_rate.add(p)
		main_status.set(`$(search-fuzzy) 3/3 Indexing ${Math.round(p * 100)}%`, index_status_details)
	}
	// What the main indexing is doing, for the status bar tooltip / click details and the up-front estimate.
	let index_status = { phase: '', started_at: 0, phase_started_at: 0, files: 0, progress: 0 }
	let index_rate = recent_rate()
	let set_index_phase = (/** @type string */ phase) => {
		index_status.phase = phase
		index_status.phase_started_at = Date.now()
		index_status.progress = 0
		index_rate.reset()
	}
	let on_index_start = (/** @type number */ files) => {
		set_index_phase('3/3 Indexing file contents')
		index_status.files = files
		let estimate_ms = files * index_ms_per_file_estimate
		if (estimate_ms > long_task_notice_ms)
			vscode.window.showInformationMessage(`Search++: indexing ${files.toLocaleString()} files will take about ${format_duration(estimate_ms)}. Search results fill in as it goes. Click on the status bar for more infos.`)
	}
	let index_status_details = () => {
		let now = Date.now()
		let lines = ['Search++ — workspace index', '']
		if (! index_status.phase)
			lines.push('Idle: the index is up to date and kept in sync with file changes.')
		else {
			lines.push('Current step: ' + index_status.phase)
			if (index_status.phase.startsWith('3/3')) {
				lines.push(`Files to (re)index: ${index_status.files.toLocaleString()}`)
				lines.push(`Progress: ${Math.round(index_status.progress * 100)}%`)
				let rate = index_rate.get()
				let remaining = rate > 0
					? (1 - index_status.progress) / rate
					: index_status.files * (1 - index_status.progress) * index_ms_per_file_estimate
				lines.push('Remaining (estimated): ' + format_duration(remaining))
			}
			lines.push('Elapsed: ' + format_duration(now - index_status.started_at))
			lines.push('', 'Steps: 1/3 listing files (ripgrep), 2/3 checking modification times, 3/3 indexing new/changed file contents. Interrupted indexing resumes after a restart.')
		}
		lines.push('', `Index database: ${main_db_path} (${format_bytes(file_size(main_db_path))})`)
		return lines.join('\n')
	}

	let is_scanning = false
	let indexing_in_flight = false // true while a sync_files drain runs in the worker
	let rescan_after_indexing = false
	let scan = async () => {
		if (is_scanning)
			return log_warn('duplicate scan')
		// A fresh scan means the in-flight pass is indexing a now-stale file set (e.g. another branch
		// switch). Cancel it instead of waiting it out: progress is committed per sub-batch so nothing is
		// lost, and the follow-up sync re-diffs and skips whatever already landed. The cancelled sync's
		// .finally re-triggers this scan. (Without it, a 10-min index of a branch you already left would
		// have to finish before the correct scan could even start.)
		if (indexing_in_flight) {
			rescan_after_indexing = true
			indexer_client.cancel_indexing().catch((/** @type any */ e) => log_error('cancel_indexing failed', e))
			return log_debug('cancelling in-flight indexing to rescan')
		}
		is_scanning = true
		let start = Date.now()
		log_debug('scanning...')
		index_status.started_at = start
		set_index_phase('1/3 Listing files')
		indexer_client.vcs_set_paused(true).catch(() => {}) // git history indexing yields to the workspace index
		main_status.now('$(search-fuzzy) 1/3 Listing', index_status_details)
		let exclude_patterns = get_exclude_patterns()
		log_debug('exclude_patterns', exclude_patterns, 'name-only (watcher excludes)', get_name_only_patterns())
		let new_files
		try {
			new_files = await find_files({ excludes: exclude_patterns, name_only: get_name_only_patterns() })
		} catch (e) {
			is_scanning = false
			main_status.now('')
			index_status.phase = ''
			indexer_client.vcs_set_paused(false).catch(() => {})
			return log_error('Scanning (ripgrep) failed: ' + (e.message || e))
		}
		log_debug('stat files...')
		name_only_paths = new Set(new_files.filter(f => ! f.index_content).map(f => f.uri.path))
		indexed_paths = new Set(new_files.filter(f => f.index_content).map(f => f.uri.path))
		// Stat in bounded chunks with periodic yields, so the extension-HOST event loop stays responsive
		// (file watcher, other extensions) instead of being starved while ~250k stat completions drain
		// back-to-back. libuv only runs a few stats at once regardless, so capping in-flight work costs no
		// throughput. Time-based yield mirrors the indexer's disk-yield.
		/** @type {FileMeta[]} */
		let new_file_metas = []
		const stat_chunk_size = 1000
		let last_stat_pause = Date.now()
		let last_stat_progress = Date.now()
		set_index_phase('2/3 Checking file modification times')
		main_status.now('$(search-fuzzy) 2/3 Scanning 0%', index_status_details)
		for (let i = 0; i < new_files.length; i += stat_chunk_size) {
			let metas = await Promise.all(new_files.slice(i, i + stat_chunk_size)
				.map(f => uri_to_file_meta(f.uri, f.index_content).catch(() => null))) // file may vanish between listing and stat
			for (let m of metas)
				if (m)
					new_file_metas.push(m)
			if (Date.now() - last_stat_progress > 250) {
				let frac = (i + stat_chunk_size) / new_files.length
				main_status.set(`$(search-fuzzy) 2/3 Scanning ${Math.min(100, Math.round(frac * 100))}%`, index_status_details)
				last_stat_progress = Date.now()
			}
			if (Date.now() - last_stat_pause > 90) {
				await sleep(5)
				last_stat_pause = Date.now()
			}
		}

		main_status.now('')
		log_debug(`scanning took ${(Date.now() - start) / 1000} seconds`)
		is_scanning = false
		// The worker owns the index: it diffs the new file set against what's stored, (re)indexes
		// changed files and removes files that no longer exist.
		indexing_in_flight = true
		indexer_client.sync_files(/** @type {FileMeta[]} */ (new_file_metas)) // eslint-disable-line no-extra-parens
			.then(() => prefetch_default_order(indexer_client)) // warm the picker's empty-query order so Ctrl+P is instant
			.catch((/** @type any */ e) => log_error('sync_files failed', e))
			.finally(() => {
				indexing_in_flight = false
				index_status.phase = ''
				indexer_client.vcs_set_paused(false).catch(() => {})
				if (rescan_after_indexing) {
					rescan_after_indexing = false
					scan_debounced()
				}
			})
	}
	let scan_debounced = () => debounce(scan, 2500)

	setTimeout(scan, 10)

	vscode.workspace.onDidChangeWorkspaceFolders(scan_debounced)

	let watcher = vscode.workspace.createFileSystemWatcher('**')
	// Diagnostic: indexing runs in a worker thread, so a frozen status bar/log means the extension-HOST
	// event loop is blocked, not the indexer. This heartbeat logs late ticks and attributes how many
	// `**`-watcher events (and how much isMatch/get_exclude_patterns time) landed in that window.
	let watcher_events = 0
	let file_changed_ms = 0
	let last_beat = Date.now()
	let heartbeat = setInterval(() => {
		let now = Date.now()
		let lag = now - last_beat - 1000
		last_beat = now
		if (lag > 1000)
			log_info(`host event-loop blocked ~${(lag / 1000).toFixed(1)}s | watcher_events=${watcher_events} isMatch=${file_changed_ms}ms in window`)
		watcher_events = 0
		file_changed_ms = 0
	}, 1000)
	context.subscriptions.push({ dispose: () => clearInterval(heartbeat) })
	/** @type {Map<string, vscode.Uri>} */
	let pending_changed = new Map()
	let flush_changed = async () => {
		let uris = [...pending_changed.values()]
		pending_changed.clear()
		if (! uris.length)
			return
		// Classify any paths not seen by the last scan (e.g. freshly created files) with a single
		// gitignore-honoured ripgrep listing, so gitignored files are never content-indexed.
		let unknown = uris.filter(u => ! indexed_paths.has(u.path) && ! name_only_paths.has(u.path))
		if (unknown.length)
			try {
				let indexed_now = await find_indexed_paths({ excludes: get_content_exclude_patterns() })
				for (let u of unknown)
					(indexed_now.has(u.path) ? indexed_paths : name_only_paths).add(u.path)
			} catch (e) {
				log_error('classifying changed files failed', e)
			}
		let metas = (await Promise.all(uris.map(u =>
			uri_to_file_meta(u, ! name_only_paths.has(u.path)).catch(() => null)))) // file may vanish between event and stat
			.filter((/** @type {FileMeta?} */ m) => !! m)
		if (metas.length)
			indexer_client.index_files(/** @type {FileMeta[]} */ (metas)) // eslint-disable-line no-extra-parens
				.then(() => rerun_search_live())
				.catch((/** @type any */ e) => log_error('index_files failed', e))
		if (metas.length)
			mark_file_list_stale(indexer_client) // mtimes/new files reorder the picker's empty-query list
	}
	/** @type {Set<string>} */
	let pending_deleted = new Set()
	// Batch deletes into one debounced delete_paths RPC (mirrors flush_changed). A branch switch or
	// dependency install deletes hundreds of files at once; one RPC per file floods the worker's queue.
	let flush_deleted = () => {
		let paths = [...pending_deleted]
		pending_deleted.clear()
		if (! paths.length)
			return
		indexer_client.delete_paths(paths)
			.then(() => rerun_search_live())
			.catch((/** @type any */ e) => log_error('delete_paths failed', e))
		mark_file_list_stale(indexer_client) // removed files must drop out of the picker's empty-query list
	}
	let file_changed = async (/** @type vscode.Uri */ uri) => {
		if (uri.fsPath.endsWith('/FETCH_HEAD'))
			return false
		watcher_events++
		log_debug('file changed', uri.fsPath)
		if (gitignore_filenames.some(i => uri.path.endsWith('/' + i)))
			return scan_debounced()
		// files.exclude / search.exclude matches are dropped here; watcher excludes (search++.watcherExclude, which
		// VS Code's watcher doesn't know) go on and get classified name-only in flush_changed
		let t = Date.now()
		let excluded = is_path_excluded(uri.path)
		file_changed_ms += Date.now() - t
		if (excluded) { // TODO test
			log_debug('but is excluded')
			return false
		}
		pending_deleted.delete(uri.path) // a (re)index supersedes a pending delete of the same path
		pending_changed.set(uri.path, uri)
		debounce(flush_changed, 1000)
	}
	watcher.onDidChange(file_changed)
	watcher.onDidCreate(file_changed)
	watcher.onDidDelete((uri) => {
		log_debug('delete doc onDidDelete', uri.path)
		indexed_paths.delete(uri.path)
		name_only_paths.delete(uri.path)
		pending_changed.delete(uri.path) // a delete supersedes a pending (re)index of the same path
		pending_deleted.add(uri.path)
		debounce(flush_deleted, 1000)
		if (gitignore_filenames.some(i => uri.path.endsWith('/' + i)))
			scan_debounced()
	})

	vscode.workspace.onDidChangeConfiguration((event) => {
		if (event.affectsConfiguration('search++.verboseLogging'))
			update_verbose()
		if (event.affectsConfiguration('search++.gitHistory'))
			on_vcs_setting_changed()
		if (event.affectsConfiguration('search++.maxIndexSizeMb') ||
			event.affectsConfiguration('search++.maxAverageLineLength'))
			// applied to newly added/changed files only; existing files keep their current state until a
			// manual rebuild (wiping a huge index on every tweak would be far too expensive).
			indexer_client.set_index_params(get_index_params())
				.catch((/** @type any */ e) => log_error('set_index_params failed', e))
		if (exclude_config_keys.some(f => event.affectsConfiguration(f)) ||
			event.affectsConfiguration('search.useIgnoreFiles') ||
			event.affectsConfiguration('search.useGlobalIgnoreFiles') ||
			event.affectsConfiguration('search++.useIgnoreFiles') ||
			event.affectsConfiguration('search++.useGlobalIgnoreFiles')) {
			exclude_patterns_cache = null // config changed: rebuild the cached exclude globs on next use
			name_only_patterns_cache = null
			exclude_regexps_cache = null
			name_only_regexps_cache = null
			return scan_debounced()
		}
	})

	/** @type {vscode.WebviewView | null} */
	let webview = null
	/** @type {SearchParams|null} */
	let last_search = null
	// Bumped on every new search/clear so a slow phase-2 (line scan) from a superseded query can't
	// overwrite the results of the query the user is now looking at.
	let search_gen = 0
	// The AbortController of the current ripgrep fallback (regex with no prefilterable literal), so a
	// superseded or cleared search can kill the still-running rg process instead of leaking it.
	/** @type {AbortController|null} */
	let active_rg_abort = null
	// Highlight for every occurrence of the query in an opened file, mirroring the built-in search.
	let match_highlight_decoration = vscode.window.createTextEditorDecorationType({
		backgroundColor: new vscode.ThemeColor('editor.findMatchHighlightBackground'),
		overviewRulerColor: new vscode.ThemeColor('editor.findMatchHighlightBackground'),
		overviewRulerLane: vscode.OverviewRulerLane.Center,
	})
	context.subscriptions.push(match_highlight_decoration)
	// While the Search++ view is visible, every visible editor shows the current query's matches (updated
	// as you type, switch editors or edit); hiding the view or clearing the query removes them.
	let highlight_visible_editors = () => {
		let active = !! webview?.visible && !! last_search?.query?.trim()
		for (let editor of vscode.window.visibleTextEditors)
			editor.setDecorations(match_highlight_decoration, active ? compute_highlights(editor.document, last_search, -1).ranges : [])
	}
	/** @type {NodeJS.Timeout|undefined} */
	let highlight_edit_timer
	context.subscriptions.push(
		vscode.window.onDidChangeVisibleTextEditors(highlight_visible_editors),
		vscode.workspace.onDidChangeTextDocument(e => {
			if (! vscode.window.visibleTextEditors.some(ed => ed.document === e.document))
				return
			clearTimeout(highlight_edit_timer)
			highlight_edit_timer = setTimeout(highlight_visible_editors, 300)
		}),
	)
	// Runs the current search and posts the outcome. `type` is 'results' for a fresh search (webview
	// replaces its list) or 'results_live' for an in-place update after the index changed. The line index
	// resolves matches (file + line number + preview) in a single DB query with no file reads, so the
	// whole result set is posted at once — no streaming, no placeholder skeleton, no layout shift.
	let run_search = async (/** @type {SearchParams} */ params, /** @type {'results'|'results_live'} */ type) => {
		let folders = vscode.workspace.workspaceFolders || []
		let workspace_folders = folders.map(folder => ({ name: folder.name, path: folder.uri.path }))
		let include = parse_patterns(params.include)
		let exclude = parse_patterns(params.exclude)
		let case_sensitive = !! params.case_sensitive
		let gen = ++search_gen
		// A new search supersedes any in-flight rg fallback; stop it so it isn't left scanning.
		if (active_rg_abort) {
			active_rg_abort.abort()
			active_rg_abort = null
		}
		/** @type {{results:{path:string, matches:{line_number:number, line_text:string}[]}[], has_more:boolean}} */
		let found
		if (params.regex) {
			try {
				new RegExp(params.query, case_sensitive ? '' : 'i') // eslint-disable-line no-new
			} catch (e) {
				if (gen !== search_gen)
					return
				// invalid regex: clear results and tell the webview so it can flag the input
				return webview?.webview.postMessage({ type, phase: 'lines', query: params.query, has_more: false, results: [], workspace_folders, regex_error: String((/** @type any */ (e))?.message || e) }) // eslint-disable-line no-extra-parens
			}
			let literals = extract_required_literals(params.query)
			if (literals.length)
				found = await indexer_client.search_lines_regex(params.query, case_sensitive, literals, 1000, { include, exclude, roots: folders.map(f => f.uri.path) })
			else {
				active_rg_abort = new AbortController()
				found = await ripgrep_search_lines({
					pattern: params.query, case_sensitive, include, exclude, exclude_globs: get_content_exclude_patterns(), limit: 1000, signal: active_rg_abort.signal,
					// Stream matches as rg finds them (a scan over an unignored tree can take a while), so the
					// user sees results immediately like the built-in search instead of waiting for the whole run.
					on_partial: (results, has_more) => {
						if (gen !== search_gen)
							return
						webview?.webview.postMessage({ type, phase: 'partial', query: params.query, has_more, workspace_folders, results: results.map(r => ({ ...r, icon: icon_file_name(r.path) })) })
					},
				})
			}
		} else if (params.query.includes('\n'))
			found = await indexer_client.search_block(params.query, 1000, { include, exclude, roots: folders.map(f => f.uri.path), case_sensitive })
		else if (params.file_scope)
			found = await indexer_client.search_lines_in_files(params.query, { include, exclude, roots: folders.map(f => f.uri.path), case_sensitive })
		else
			found = await indexer_client.search_lines(params.query, 1000, { include, exclude, roots: folders.map(f => f.uri.path), case_sensitive })
		if (gen !== search_gen)
			return
		// Fold in open editors the index can't see (untitled / unsaved / out-of-workspace), like built-in
		// search. Fresh in-memory content replaces a stale indexed dupe (dirty files); new docs are appended.
		let open_docs = scan_open_documents(params.query, { regex: !! params.regex, file_scope: !! params.file_scope && ! params.regex, case_sensitive, roots: folders.map(f => f.uri.path), limit: 1000 })
		let merged = found.results
		if (open_docs.length) {
			let by_path = new Map(found.results.map(r => [r.path, r]))
			for (let d of open_docs)
				by_path.set(d.path, d)
			merged = [...by_path.values()]
		}
		let current = merged.map(r => ({ ...r, icon: icon_file_name(r.path) }))
		// Git history goes in a second pass so current results never wait for it. Multi-line and
		// terms-anywhere-in-file queries have no history counterpart (history isn't stored as whole files).
		let with_history = vcs_enabled() && ! params.query.includes('\n') && ! (params.file_scope && ! params.regex)
		// an in-place live refresh only keeps rows it receives, so it must get current + history in one message
		if (! with_history || type !== 'results_live')
			webview?.webview.postMessage({
				type,
				phase: with_history ? 'partial' : 'lines',
				query: params.query,
				has_more: found.has_more,
				results: current,
				workspace_folders,
			})
		if (! with_history)
			return
		let history = filter_history(await search_history(params, { include, exclude, roots: folders.map(f => f.uri.path), case_sensitive }), current)
		if (gen !== search_gen)
			return
		webview?.webview.postMessage({
			type,
			phase: 'lines',
			query: params.query,
			has_more: found.has_more,
			results: [...current, ...history],
			workspace_folders,
		})
	}
	/** History lines the view shouldn't show: paths the exclude settings keep out of the main index too, and lines
	 * still present unchanged in the current file (removed once, added back later, e.g. a reverted revert). */
	let filter_history = (/** @type {any[]} */ history, /** @type {{path:string, matches:{line_text:string}[]}[]} */ current) => {
		let live = new Set(current.flatMap(r => r.matches.map(m => r.path + '\n' + m.line_text.trim())))
		return history.flatMap(r => {
			if (r.source !== 'history')
				return [r]
			if (is_content_excluded(r.path))
				return []
			let matches = r.matches.filter((/** @type {{line_text:string}} */ m) => ! live.has(r.path + '\n' + m.line_text.trim()))
			return matches.length ? [{ ...r, matches }] : []
		})
	}
	/** History results shaped for the webview: files of deleted lines (each line opens its own revision)
	 * and commits/stashes (one row each, matches = message lines). Errors never affect current results. */
	let search_history = async (/** @type {SearchParams} */ params, /** @type {{include:string[], exclude:string[], roots:string[], case_sensitive:boolean}} */ filter) => {
		try {
			let literals = params.regex ? extract_required_literals(params.query) : []
			if (params.regex && ! literals.length)
				return []
			let [lines, commits] = await Promise.all([
				params.regex
					? indexer_client.history_search_lines_regex(params.query, filter.case_sensitive, literals, 300, filter)
					: indexer_client.history_search_lines(params.query, 300, filter),
				indexer_client.history_search_commits(params.query, 100, { case_sensitive: filter.case_sensitive, regex: !! params.regex, literals, roots: filter.roots }),
			])
			return [
				...lines.results.map(r => ({
					path: r.path,
					source: 'history',
					icon: icon_file_name(r.path),
					matches: r.matches.map(m => ({
						line_number: m.line_number, line_text: m.line_text, vcs_label: vcs_label(m.vcs), vcs_kind: m.vcs.kind === KIND_STASH ? 'stash' : m.vcs.kind === KIND_BRANCH ? 'branch' : 'deleted', uri: revision_uri(m.vcs, r.path).toString(), commit: m.vcs.kind === KIND_BRANCH ? undefined : { g: m.vcs.git_dir, h: m.vcs.hash },
						gitlens: ! gitlens_available()
							? undefined
							: m.vcs.kind === KIND_BRANCH
								? { branch: m.vcs.ref, root: r.path.slice(0, -m.vcs.rel.length - 1) }
								: { g: m.vcs.git_dir, h: m.vcs.hash, root: r.path.slice(0, -m.vcs.rel.length - 1) },
					})),
				})),
				...commits.map(c => {
					let uri = commit_uri(c.git_dir, c.hash, c.subject).toString()
					return {
						path: 'commit:' + c.hash,
						source: 'commit',
						label: `[${short_hash(c.hash)} at ${format_date(c.date)}] ${c.subject}`,
						description: c.kind === KIND_STASH ? `${c.author} \u2022 ${c.ref || 'stash'}` : c.author,
						stash: c.kind === KIND_STASH,
						uri,
						matches: c.matches.map(m => ({ ...m, uri })),
					}
				}),
			]
		} catch (e) {
			log_error('git history search failed', e)
			return []
		}
	}
	// Latest-wins single-flight for searches. better-sqlite3 runs each query synchronously on the reader
	// worker, so firing a search per keystroke queues slow (cold-index) queries the user has already typed
	// past, each of which must finish before the next starts. Keep at most one search in flight plus one
	// pending (always the newest); intermediate queries are dropped before they ever reach the worker.
	let search_in_flight = false
	/** @type {{params:SearchParams, type:'results'|'results_live'}|null} */
	let pending_search = null
	let dispatch_search = (/** @type {SearchParams} */ params, /** @type {'results'|'results_live'} */ type) => {
		if (search_in_flight) {
			pending_search = { params, type } // supersede any earlier pending search; only the newest matters
			return
		}
		search_in_flight = true
		run_search(params, type).catch((/** @type any */ e) => log_error('search failed', e)).finally(() => {
			search_in_flight = false
			if (pending_search) {
				let next = pending_search
				pending_search = null
				dispatch_search(next.params, next.type)
			}
		})
	}
	// After the index changes, refresh the visible results in place (only when the panel is visible and
	// there is an active query) so stale matches disappear without the user re-searching.
	let rerun_search_live = () => {
		if (webview?.visible && last_search?.query?.trim())
			dispatch_search(last_search, 'results_live')
	}
	context.subscriptions.push(vscode.window.registerWebviewViewProvider(EXT_ID, {
		resolveWebviewView(/** @type {vscode.WebviewView} */ webview_view) {
			webview = webview_view
			webview_view.onDidChangeVisibility(highlight_visible_editors)
			webview_view.webview.options = {
				enableScripts: true,
				localResourceRoots: [
					context.extensionUri,
					vscode.Uri.joinPath(context.extensionUri, 'dist', 'webview'),
				],
			}
			webview_view.webview.html = readFileSync(context.asAbsolutePath('./src/webview.html'), 'utf-8')
				.replace('<base href="{BASE_URL}" />', `<base href="${webview.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, '/'))}" />`)

			webview_view.webview.onDidReceiveMessage(async (message) => {
				if (message.type === 'search') {
					last_search = { query: message.query, include: message.include, exclude: message.exclude, case_sensitive: !! message.case_sensitive, regex: !! message.regex, file_scope: !! message.file_scope }
					highlight_visible_editors()
					if (! message.query?.trim()) {
						search_gen++ // cancel any in-flight phase-2 from a previous query
						pending_search = null // drop any queued search; we're clearing
						if (active_rg_abort) {
							active_rg_abort.abort()
							active_rg_abort = null
						}
						return webview?.webview.postMessage({ type: 'results', phase: 'lines', query: message.query || '', results: [], has_more: false, workspace_folders: [] })
					}
					dispatch_search(last_search, 'results')
				} else if (message.type === 'has_results')
					vscode.commands.executeCommand('setContext', 'search++.hasResults', !! message.value)
				else if (message.type === 'ready')
					post_tree_settings()
				else if (message.type === 'log')
					log_debug('[webview]', ...message.args || [])
				else if (message.type === 'open_commit')
					vscode.commands.executeCommand('search++.openCommitDetails', message.commit)
				else if (message.type === 'open_gitlens')
					vscode.commands.executeCommand(message.gitlens?.branch ? 'search++.openBranchInGitLens' : 'search++.openCommitInGitLens', message.gitlens)
				else if (message.type === 'open_file') {
					let uri = message.uri ? vscode.Uri.parse(message.uri) : vscode.Uri.file(message.path)
					let editor = await vscode.window.showTextDocument(uri)
					if (! message.line_number)
						return
					let line = message.line_number - 1
					let { ranges, selection: target } = compute_highlights(editor.document, last_search, line)
					editor.setDecorations(match_highlight_decoration, ranges)
					let selection = target
						? new vscode.Selection(target.start, target.end)
						: new vscode.Selection(line, 0, line, 0)
					editor.selection = selection
					editor.revealRange(new vscode.Range(selection.start, selection.end), vscode.TextEditorRevealType.InCenter)
				}
			})
		},
	}, { webviewOptions: { retainContextWhenHidden: true } }))
	let post_tree_settings = () => {
		let tree = vscode.workspace.getConfiguration('workbench.tree')
		webview?.webview.postMessage({ type: 'tree_settings', sticky: tree.get('enableStickyScroll') !== false, sticky_max: tree.get('stickyScrollMaxItemCount') ?? 7 })
	}
	context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
		if (event.affectsConfiguration('workbench.tree.enableStickyScroll') || event.affectsConfiguration('workbench.tree.stickyScrollMaxItemCount'))
			post_tree_settings()
	}))

	let status_bar_item_command = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left)
	context.subscriptions.push(status_bar_item_command)
	status_bar_item_command.tooltip = 'Search++ extension'
	status_bar_item_command.command = 'search++.showIndexStatus'
	let main_status = throttled_status(status_bar_item_command)
	status_bar_item_command.show()

	// ---- git history (VCS) index: built in the background by its own worker, into its own db ----
	let vcs_db_path = path.join(context.storageUri.fsPath, 'index', 'index6-vcs-history.db')
	let vcs_enabled = () => vscode.workspace.getConfiguration().get('search++.gitHistory') !== false
	let vcs_status_bar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left)
	vcs_status_bar.command = 'search++.showGitHistoryStatus'
	context.subscriptions.push(vcs_status_bar)
	let vcs_status = throttled_status(vcs_status_bar)
	let vcs_bar_visible = false
	let hide_vcs_status_bar = () => {
		vcs_status.cancel()
		vcs_bar_visible = false
		vcs_status_bar.hide()
	}
	/** @type {import('./indexer-client').VcsProgress|null} */
	let vcs_progress = null
	let vcs_active_since = 0
	let vcs_rate = recent_rate()
	let vcs_notice_shown = false
	let vcs_status_details = () => {
		let now = Date.now()
		let p = vcs_progress
		let lines = ['Search++ \u2014 git history index', '',
			'Indexes the git history of the workspace\'s repositories, so the search view, Ctrl+T and the file picker also find deleted lines, deleted files, commit messages, stashed changes and code that only exists on other (unmerged) branches.', '']
		if (! vcs_enabled())
			lines.push('Disabled via the setting "search++.gitHistory".')
		else if (! p?.active)
			lines.push('Idle: up to date. New commits, pulls, checkouts, branches and stashes are picked up automatically.')
		else {
			let step_names = ['Commit messages and stashes', 'Unmerged branches (vs. the default branch), then comparing your checkout with it', 'Commit diffs (full file contents history']
			lines.push(...step_names.map((name, i) => `${i + 1 < p.step ? '\u2713' : i + 1 === p.step ? '\u25b6' : '\u00b7'} Step ${i + 1}/${p.steps}: ${name}`), '')
			lines.push('Currently: ' + p.phase + (p.repo ? ` (${p.repo})` : ''))
			let unit = p.step === 3 ? 'commits' : p.step === 2 ? 'branches' : 'repositories'
			lines.push(`Progress of this step: ${p.done.toLocaleString()} / ${p.total.toLocaleString()} ${unit} (${p.total ? Math.floor(p.done / p.total * 100) : 0}%)`)
			lines.push(`Commit diffs overall: ${p.commits_done.toLocaleString()} / ${p.commits_total.toLocaleString()}`)
			lines.push('Elapsed: ' + format_duration(now - vcs_active_since))
			let rate = vcs_rate.get()
			let step_remaining = rate > 0 ? (p.total - p.done) / rate : (p.total - p.done) * (p.step === 2 ? vcs_ms_per_branch_estimate : vcs_ms_per_commit_estimate)
			let later = p.step < 3 ? (p.commits_total - p.commits_done) * vcs_ms_per_commit_estimate : 0
			lines.push('Remaining (estimated): ' + format_duration(step_remaining + later) + (later ? ` (this step: ${format_duration(step_remaining)})` : ''))
			lines.push('', 'Runs in the background at low CPU/IO priority, pauses while the workspace index is updating, and resumes where it left off after a restart.')
		}
		lines.push('', `History database: ${vcs_db_path} (${format_bytes(file_size(vcs_db_path))})`, 'Disable via the setting "search++.gitHistory". "Rebuild Index" never touches this database.')
		return lines.join('\n')
	}
	on_vcs_progress = (p) => {
		if (! vcs_progress?.active && p.active)
			vcs_active_since = Date.now()
		if (p.step !== vcs_progress?.step)
			vcs_rate.reset()
		vcs_rate.add(p.done)
		vcs_progress = p
		if (! p.active || ! vcs_enabled()) {
			hide_vcs_status_bar()
			return
		}
		vcs_status.set(`$(search-fuzzy) Indexing(git) ${p.step}/${p.steps} ${p.total ? Math.floor(p.done / p.total * 100) : 0}%`, vcs_status_details)
		if (! vcs_bar_visible) {
			vcs_bar_visible = true
			vcs_status_bar.show()
		}
	}
	on_vcs_start = ({ remaining, remaining_branches }) => {
		let estimate_ms = remaining * vcs_ms_per_commit_estimate + remaining_branches * vcs_ms_per_branch_estimate
		if (vcs_notice_shown || estimate_ms <= long_task_notice_ms)
			return
		vcs_notice_shown = true
		vscode.window.showInformationMessage(`Search++: indexing the git history (${remaining.toLocaleString()} commits, ${remaining_branches.toLocaleString()} unmerged branches) will take about ${format_duration(estimate_ms)}. It runs in the background at low priority. Click on the status bar for more infos.`)
	}

	/** @type {Map<string, Promise<string|null>>} */
	let git_dir_cache = new Map()
	/** Shared git dir of a worktree root, so clones of the same repo's worktrees are indexed once. */
	let git_common_dir = (/** @type string */ root) => {
		let p = git_dir_cache.get(root)
		if (! p) {
			p = new Promise(resolve => execFile('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: root }, (err, out) => resolve(err ? null : String(out).trim())))
			git_dir_cache.set(root, p)
		}
		return p
	}
	let git_text = (/** @type string */ git_dir, /** @type string[] */ args) => new Promise((resolve, reject) =>
		execFile('git', ['--git-dir', git_dir, ...args], { maxBuffer: 512 * 1024 * 1024, encoding: 'utf8' }, (err, out) => err ? reject(err) : resolve(out)))

	/** @type {import('./vscode.git').API|null} */
	let git_api = null
	/** @type {NodeJS.Timeout|undefined} */
	let vcs_sync_timer
	let run_vcs_sync = async () => {
		if (! vcs_enabled() || ! git_api)
			return
		let folders = (vscode.workspace.workspaceFolders || []).map(f => f.uri.fsPath)
		let in_workspace = (/** @type string */ p) => folders.some(f => p === f || p.startsWith(f + path.sep))
		/** @type {Map<string, {root:string, cwd:string}>} git dir -> worktree root (uri path) + its fs path */
		let repos = new Map()
		for (let repo of git_api.repositories) {
			if (! in_workspace(repo.rootUri.fsPath))
				continue
			let git_dir = await git_common_dir(repo.rootUri.fsPath)
			let known = git_dir ? repos.get(git_dir) : undefined
			if (git_dir && (! known || repo.rootUri.path.length < known.root.length))
				repos.set(git_dir, { root: repo.rootUri.path, cwd: repo.rootUri.fsPath })
		}
		if (repos.size && vcs_enabled())
			indexer_client.vcs_sync([...repos].map(([git_dir, r]) => ({ git_dir, ...r })))
				.catch((/** @type any */ e) => log_error('git history sync failed', e))
	}
	let schedule_vcs_sync = (delay = 3000) => {
		clearTimeout(vcs_sync_timer)
		vcs_sync_timer = setTimeout(() => { run_vcs_sync().catch((/** @type any */ e) => log_error('git history sync failed', e)) }, delay)
	}
	// Repository.state changes on nearly anything; only HEAD/ref/change-count changes can mean new
	// commits, rewritten history or a stash push/pop (the worker then diffs refs against its db).
	let watch_repo = (/** @type {import('./vscode.git').Repository} */ repo) => {
		let signature = () => {
			let s = repo.state
			return [s.HEAD?.commit, s.refs.map(r => r.name + '=' + r.commit).join(','), s.indexChanges.length, s.workingTreeChanges.length].join('|')
		}
		let last = signature()
		context.subscriptions.push(repo.state.onDidChange(() => {
			let sig = signature()
			if (sig === last)
				return
			last = sig
			schedule_vcs_sync()
		}))
		schedule_vcs_sync()
	}
	let init_git = async () => {
		if (git_api)
			return schedule_vcs_sync(0)
		let ext = vscode.extensions.getExtension('vscode.git')
		if (! ext)
			return log_info('git extension unavailable, no git history index')
		let api = (ext.isActive ? ext.exports : await ext.activate()).getAPI(1)
		git_api = api
		context.subscriptions.push(api.onDidOpenRepository(watch_repo))
		for (let r of api.repositories)
			watch_repo(r)
	}
	if (vcs_enabled())
		init_git().catch((/** @type any */ e) => log_error('git history: init failed', e))
	on_vcs_setting_changed = () => {
		if (vcs_enabled())
			init_git().catch((/** @type any */ e) => log_error('git history: init failed', e))
		else {
			indexer_client.vcs_stop().catch((/** @type any */ e) => log_error('git history: stop failed', e))
			vcs_progress = null
			hide_vcs_status_bar()
		}
	}

	/** Commit details document; the header is exactly 6 lines so the message starts at COMMIT_DOC_MESSAGE_LINE. */
	let render_commit_document = async (/** @type string */ git_dir, /** @type string */ hash) => {
		let info = await indexer_client.history_commit_info(git_dir, hash).catch(() => null)
		if (! info)
			try {
				return await git_text(git_dir, ['show', '--stat', '--format=fuller', '--no-color', hash])
			} catch {
				return `commit ${hash}\n\n(not available in git anymore and not in the history index)`
			}
		let stat = ''
		try {
			stat = await render_changed_files(git_dir, hash)
		} catch (e) {
			report_git_error(e)
			stat = '(this commit is no longer available in git; showing what the history index stored)'
		}
		return [
			`${info.kind === KIND_STASH ? 'stash' : 'commit'} ${info.hash}`,
			`Author:     ${info.author} <${info.email}>`,
			`Date:       ${new Date(info.date * 1000).toString()}`,
			`Repository: ${info.root}`,
			info.ref ? `Stash:      ${info.ref}` : '',
			'',
			...info.lines,
			'',
			stat,
		].join('\n')
	}
	context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(VCS_SCHEME, {
		provideTextDocumentContent: async (uri) => {
			let q = JSON.parse(uri.query)
			if (q.c)
				return render_commit_document(q.g, q.c)
			if (q.e) // the missing side of an added/deleted file in a diff
				return ''
			try {
				return String(await git_text(q.g, ['show', `${q.r}:${q.p}`]))
			} catch (e) {
				report_git_error(e)
				return `Search++: this revision is no longer available in git (${q.r}:${q.p}).\n${String(/** @type any */ (e)?.message || e)}` // eslint-disable-line no-extra-parens
			}
		},
	}))
	context.subscriptions.push(vscode.workspace.onDidOpenTextDocument(doc => {
		if (doc.uri.scheme !== VCS_SCHEME || doc.languageId !== 'plaintext')
			return
		let language = revision_language(doc.uri)
		if (language && language !== 'plaintext')
			vscode.languages.setTextDocumentLanguage(doc, language).then(undefined, (/** @type any */ e) => log_debug('git history: setting language failed', e))
	}))
	register_vcs_actions(context, { commit_info: (git_dir, hash) => indexer_client.history_commit_info(git_dir, hash) })

	// this pattern always shows the results but with a lower specificity than language-based providers,
	// so they tend to show up lower than others. however with partial matches (while typing), there is a
	// much higher chance of showing up at the top which is not ideal. This might be unavoidable because
	// this very extension provides just *so many* results regardless of what you type.
	// Tried several other patterns / args, this is the best I could come up with.
	context.subscriptions.push(vscode.languages.registerCompletionItemProvider({ pattern: '**' }, {
		async provideCompletionItems(doc, pos, token) {
			let word = (doc.getText(doc.getWordRangeAtPosition(pos)).match(word_split_regex) || [])[0]
			log_debug('provideCompletionItems', word)
			// VS Code fires this on every keystroke from the first letter; a 1-2 char prefix matches a huge
			// slice of the index (slow) and is rarely useful, and the single worker thread would be blocked
			// for that whole query, stalling every other request. Only answer once enough has been typed.
			if (! word || word.length < min_completion_prefix_length)
				return
			let dict = await indexer_client.autocomplete_word(word, 2000) // TODO configurable
			if (token.isCancellationRequested) // the user typed on; VS Code has moved to a newer request
				return
			log_debug(`${dict.length} results`)
			return dict.map((d) => {
				let item = new vscode.CompletionItem(String(d), vscode.CompletionItemKind.Text)
				item.detail = 'Search++'
				// item.sortText = 'zzz' + String(i).padStart(5, '0')
				item.filterText = String(d)
				return item
			})
		},
		async resolveCompletionItem(item) {
			let word = typeof item.label === 'string' ? item.label : item.label.label
			let limit = 250
			let paths = await indexer_client.find_paths_by_word(word, limit) // TODO configurable
			if (paths.length > 0) {
				item.detail = `Search++ (found in ${paths.length} file${paths.length === 1 ? '' : 's'}${paths.length === limit ? ' (or more)' : ''})`

				let workspace_folders = vscode.workspace.workspaceFolders || []
				let relative_paths = paths.map(path => {
					// find the workspace folder this file belongs to
					let workspace_folder = null
					let longest_match = 0
					for (const folder of workspace_folders)
						if (path.startsWith(folder.uri.path + '/') && folder.uri.path.length > longest_match) {
							workspace_folder = folder
							longest_match = folder.uri.path.length
						}

					if (! workspace_folder)
						// fallback to absolute path
						return path

					let relative_path = path.substring(workspace_folder.uri.path.length + 1)
					let parts = relative_path.split('/')
					let filename = parts.pop()
					let dir_path = parts.join('/')

					return dir_path ? `${filename} • ${workspace_folder.name}/${dir_path}` : `${filename} • ${workspace_folder.name}`
				})

				item.documentation = new vscode.MarkdownString(`Found in:\n\`\`\`\n${relative_paths.join('\n')}\n\`\`\``)
			}
			return item
		},
	}))
	let skip_definition_lookup = new Set()
	// The ** matcher is very greedy and it seems to not be possible to lower its specificity, even with long delays,
	// so VSCode would always wait for us and merge our often useless results with the precise results of advanced
	// lsp providers. Therefore this definition lookup has a sub-lookup for the very same doc/pos inside (does VSCode
	// cache this? or does this slow things down a lot?) to see if there are other providers present, and if so,
	// skips providing any results. This seems to be the only way to be an actual fallback definition provider (?).
	// https://stackoverflow.com/q/79807244/
	context.subscriptions.push(vscode.languages.registerDefinitionProvider({ pattern: '**' }, {
		async provideDefinition(doc, pos) {
			let word = (doc.getText(doc.getWordRangeAtPosition(pos)).match(word_split_regex) || [])[0]
			if (! word) // || word.length < min_word_length)
				return
			let definition_hash = doc.uri.toString() + ':' + pos.line + ':' + pos.character
			if (skip_definition_lookup.has(definition_hash))
				// avoid infinite loop
				return void skip_definition_lookup.delete(definition_hash)
			skip_definition_lookup.add(definition_hash)
			let has_other_providers = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', doc.uri, pos)
			if (/** @type {any} */ (has_other_providers)?.length) // eslint-disable-line no-extra-parens
				return
			log_debug('provideDefinition', word)
			let results = await indexer_client.find_definition_lines(word, 250)
			return results.results.map(result => {
				let uri = vscode.Uri.file(result.path)
				return result.matches.map(({ line_number }) =>
					new vscode.Location(uri, new vscode.Position(line_number - 1, 0)),
				)
			}).flat()
		},
	}))

	context.subscriptions.push(
		vscode.commands.registerCommand('search++.search', async () => {
			// like the built-in search, seed with the selection (read before focus moves to the view)
			let editor = vscode.window.activeTextEditor
			let selection = editor && ! editor.selection.isEmpty
				? editor.document.getText(editor.selection).replace(/\r\n/g, '\n').slice(0, 1000)
				: ''
			// reveal & focus the Search++ view, then focus its input box
			await vscode.commands.executeCommand('search++.focus').then(undefined, () => {})
			webview?.webview.postMessage({ type: 'focus_search', query: selection.trim() ? selection : undefined })
		}),
		vscode.commands.registerCommand('search++.filePicker', () =>
			show_file_picker(indexer_client, { mode: 'file', recency, extension_uri: context.extensionUri, history: vcs_enabled, is_excluded: is_path_excluded, is_content_excluded })),
		vscode.commands.registerCommand('search++.goToTextInFile', () =>
			show_file_picker(indexer_client, { mode: 'text_in_file', recency, extension_uri: context.extensionUri, history: vcs_enabled, is_excluded: is_path_excluded, is_content_excluded })),
		vscode.commands.registerCommand('search++.goToTextInWorkspace', () =>
			show_file_picker(indexer_client, { mode: 'text_in_workspace', recency, extension_uri: context.extensionUri, history: vcs_enabled, is_excluded: is_path_excluded, is_content_excluded })),
		vscode.commands.registerCommand('search++.openRecentlyModifiedFile', () =>
			show_recently_modified(indexer_client, { include_ignored: false, extension_uri: context.extensionUri })),
		vscode.commands.registerCommand('search++.openRecentlyModifiedFileWithIgnored', () =>
			show_recently_modified(indexer_client, { include_ignored: true, extension_uri: context.extensionUri })),
		vscode.commands.registerCommand('search++.focusNextResult', () =>
			webview?.webview.postMessage({ type: 'nav', direction: 'next' })),
		vscode.commands.registerCommand('search++.focusPreviousResult', () =>
			webview?.webview.postMessage({ type: 'nav', direction: 'prev' })),
		vscode.commands.registerCommand('search++.showIndexStatus', () =>
			vscode.window.showInformationMessage('Search++: workspace index', { modal: true, detail: index_status_details() })),
		vscode.commands.registerCommand('search++.showGitHistoryStatus', () =>
			vscode.window.showInformationMessage('Search++: git history index', { modal: true, detail: vcs_status_details() })),
		vscode.commands.registerCommand('search++.rebuildIndex', async () => {
			await indexer_client.clear_index()
			vscode.window.showInformationMessage('Search++: rebuilding the index…')
			scan()
		}),
	)

	update_verbose()

	// public api of this extension:
	return { scan, file_changed, context }
}

/** Splits a comma-separated "files to include/exclude" input into individual glob tokens. */
function parse_patterns(/** @type {string|undefined} */ input) {
	return (input || '').split(',').map(s => s.trim()).filter(Boolean)
}

module.exports.deactivate = () => log_debug('extension deactivate')
