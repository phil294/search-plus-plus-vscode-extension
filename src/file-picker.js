let vscode = require('vscode')
const { log_error, log_debug } = require('./log')
const { existsSync } = require('fs')
const { load_icon_mapping, icon_file_name } = require('./file-icons')
const { is_deprioritized_path, latest_wins } = require('./util')
const { vcs_label, vcs_codicon, revision_uri, commit_uri, short_hash, format_date } = require('./vcs-ui')
const { gitlens_available } = require('./vcs-actions')
const { KIND_STASH, KIND_BRANCH } = require('./vcs-history')

/** @typedef {import('./indexer-client').IndexerClient} IndexerClient */

let workspace_roots = () =>
	(vscode.workspace.workspaceFolders || []).map(f => f.uri.path)

function relativize(/** @type string */ p, /** @type string[] */ roots) {
	let best = ''
	for (let root of roots)
		if ((p === root || p.startsWith(root + '/')) && root.length > best.length)
			best = root
	if (best)
		return p.slice(best.length + 1)
	let idx = p.lastIndexOf('/')
	return idx === -1 ? p : p.slice(idx + 1)
}

let basename = (/** @type string */ p) => {
	let i = p.lastIndexOf('/')
	return i === -1 ? p : p.slice(i + 1)
}

/** Path used for ranking: the workspace-folder name followed by the in-folder relative path (e.g.
 * `thirdeye_symfony/vendor/…/Client.php`), so folder-name tokens are matchable (plain relativize strips
 * the folder name). Files outside every folder fall back to their basename. */
function root_qualify(/** @type string */ p, /** @type {{name:string, path:string}[]} */ folders) {
	let folder = null
	let longest = -1
	for (let f of folders)
		if ((p === f.path || p.startsWith(f.path + '/')) && f.path.length > longest) {
			folder = f
			longest = f.path.length
		}
	if (! folder)
		return basename(p)
	return folder.name + '/' + p.slice(folder.path.length + 1)
}

/** Directory label for the picker: the workspace-folder name plus the in-folder directory, e.g.
 * `docker • gn_dev` for ~/docker/gn_dev/.env. Mirrors the search view's get_dir_path. */
function describe_dir(/** @type string */ p, /** @type {{name:string, path:string}[]} */ folders) {
	let folder = null
	let longest = -1
	for (let f of folders)
		if ((p === f.path || p.startsWith(f.path + '/')) && f.path.length > longest) {
			folder = f
			longest = f.path.length
		}
	if (! folder) {
		let i = p.lastIndexOf('/')
		return i === -1 ? '' : p.slice(0, i)
	}
	let rel = p.slice(folder.path.length + 1)
	let i = rel.lastIndexOf('/')
	let dir = i === -1 ? '' : rel.slice(0, i)
	if (folders.length === 1) // the folder name only disambiguates in multi-root workspaces
		return dir
	return dir ? `${folder.name} • ${dir}` : folder.name
}

// Ranking tuning for the file picker (see score_target / update_files below):
// - recently-OPENED files (RecencyStore) only count for this long; older opens are ignored so a file
//   opened once months ago doesn't keep floating to the top forever.
const recency_ranking_window_ms = 5 * 24 * 60 * 60 * 1000
// - recently-MODIFIED files (file mtime) get a score bonus that decays smoothly with age, so a file
//   touched today clearly outranks similar matches from a year ago without ever overriding the
//   basename-vs-path-match distinction (+1000) or dominating a much better fuzzy match.
const mtime_bonus_max = 300
const mtime_bonus_half_life_days = 14
// - recently-OPENED files (RecencyStore) get a strong, smoothly-decaying bonus applied to the SCORE
//   while typing (not just a tiebreak), so a file you opened minutes ago clearly outranks equally
//   fuzzy-matching files you've never touched. An explicit open is a far better relevance signal than a
//   background mtime change, so this is much stronger than mtime_bonus; it decays to 0 over the window.
const recency_bonus_max = 1500
const recency_bonus_half_life_days = 1
// - files living under a well-known dependency/build/vendor directory are rarely what you're looking
//   for, so within an equally-tight match tier they sort below ordinary matches (a `dep` sort key applied
//   AFTER the match-tightness tier). They still surface when they're a distinctly tighter match than the
//   alternatives. See is_deprioritized_path (util.js).

// The empty-query order minus recency (non-vendor first, then newest): computed by SQL on the reader
// worker (picker_default_order), so opening the picker never sorts the full file list on the host thread.
// Recently opened files are overlaid live on each open, so they don't invalidate this. After index
// changes it's marked stale and refreshed in the background; until then the previous order is served.
/** @type {string[] | null} */
let default_order_cache = null
const default_order_size = 1000
let default_order_stale = false
/** @type {NodeJS.Timeout|null} */
let default_order_refresh_timer = null
/** @type {Promise<void>|null} */
let default_order_inflight = null

let refresh_default_order = (/** @type IndexerClient */ indexer_client) => {
	default_order_inflight ||= (async () => {
		let t = Date.now()
		default_order_stale = false
		try {
			default_order_cache = await indexer_client.picker_default_order(default_order_size)
			log_debug(`file picker: default order refreshed (${default_order_cache.length} paths) in ${Date.now() - t}ms`)
		} catch (e) {
			log_error('file picker: picker_default_order failed', e)
		} finally {
			default_order_inflight = null
		}
	})()
	return default_order_inflight
}

/** Score bonus in [0, mtime_bonus_max] for a file last modified `mtime` (unix seconds) ago, halving
 * every `mtime_bonus_half_life_days` days. */
function mtime_bonus(/** @type number */ mtime) {
	let age_days = Math.max(0, (Date.now() / 1000 - mtime) / 86400)
	return mtime_bonus_max * 0.5 ** (age_days / mtime_bonus_half_life_days)
}

/** Score bonus in [0, recency_bonus_max] for a file last OPENED `ts` (unix ms) ago, halving every
 * recency_bonus_half_life_days; 0 once older than the recency window or never opened. */
function recency_bonus(/** @type number */ ts) {
	if (! ts)
		return 0
	let age_ms = Date.now() - ts
	if (age_ms <= 0)
		return recency_bonus_max
	if (age_ms > recency_ranking_window_ms)
		return 0
	return recency_bonus_max * 0.5 ** (age_ms / 86400000 / recency_bonus_half_life_days)
}

/** @type {import('vscode').Uri|null} */
let icons_dir = null

/** Loads the bundled SVG icon set (vscode-icons) once, given the extension root. */
function ensure_icons(/** @type import('vscode').Uri */ extension_uri) {
	if (icons_dir)
		return
	icons_dir = vscode.Uri.joinPath(extension_uri, 'img', 'file-icons')
	load_icon_mapping(extension_uri)
}

/** Per-file-type SVG icon Uri, or a generic codicon before the icon set has loaded. */
function file_icon(/** @type string */ path) {
	if (! icons_dir)
		return new vscode.ThemeIcon('file')
	return vscode.Uri.joinPath(icons_dir, icon_file_name(path))
}

const separator_codes = new Set([0x20, 0x2d, 0x5f, 0x2e, 0x2f, 0x5c]) // space - _ . / \

/** true if position `i` starts a new word (string start, after a separator, or a camelCase hump). */
function is_word_start(/** @type string */ target, /** @type number */ i) {
	if (i === 0)
		return true
	let prev = target.charCodeAt(i - 1)
	if (separator_codes.has(prev))
		return true
	let cur = target.charCodeAt(i)
	return prev >= 97 && prev <= 122 && cur >= 65 && cur <= 90
}

/** fuzzy match returning a quality score (higher = better) or null for no match. `q` and `t` are the
 * already-lowercased query token and target; `target` keeps its original case for word-boundary/camelCase
 * detection. A short DP finds the best alignment, rewarding contiguous runs and word-boundary starts and
 * penalising gaps, so a tight match like `default-data.ts` outranks a scattered `css-defaults...`. */
function subsequence_match(/** @type string */ q, /** @type string */ target, /** @type string */ t) {
	if (! q)
		return 0
	let n = q.length
	let m = t.length
	// fast reject: bail unless q is a subsequence of t at all (keeps the DP off the hot path).
	// charCodeAt (not t[j]) is critical: string indexing allocates a one-char string per access,
	// which over hundreds of thousands of files per keystroke dominated the whole loop.
	let qi = 0
	for (let j = 0; j < m && qi < n; j++)
		if (t.charCodeAt(j) === q.charCodeAt(qi))
			qi++
	if (qi < n)
		return null
	const NEG = -1e9
	// prev[j] = best score having matched q[0..k] with the last matched char at target position j
	let prev = new Array(m).fill(NEG)
	for (let k = 0; k < n; k++) {
		let cur = new Array(m).fill(NEG)
		let qk = q.charCodeAt(k)
		for (let j = k; j < m; j++) {
			if (t.charCodeAt(j) !== qk)
				continue
			if (k === 0) {
				let s = is_word_start(target, j) ? 5 : 0
				if (j === 0)
					s += 10 // anchored at the very start
				cur[j] = s - (j >> 2) // earlier first match is slightly better
			} else {
				let best = NEG
				for (let p = k - 1; p < j; p++) {
					if (prev[p] === NEG)
						continue
					let gap = j - p - 1
					let s = prev[p] + (gap === 0 ? 6 : -Math.min(gap, 6))
					if (s > best)
						best = s
				}
				if (best > NEG)
					cur[j] = best + (is_word_start(target, j) ? 5 : 0)
			}
		}
		prev = cur
	}
	let result = NEG
	for (let j = 0; j < m; j++)
		if (prev[j] > result)
			result = prev[j]
	return result === NEG ? null : result
}

/** True if every token occurs in `t` (already lowercased) left-to-right in the same order they were
 * typed (each as a contiguous substring after the previous one). Rewards query-order-preserving matches. */
function tokens_in_order(/** @type string[] */ tokens, /** @type string */ t) {
	let pos = 0
	for (let token of tokens) {
		let idx = t.indexOf(token, pos)
		if (idx === -1)
			return false
		pos = idx + token.length
	}
	return true
}

/** Scores `target` against pre-split, pre-lowercased query `tokens`; requires every token to match (in
 * any order). `target_lower` is the lowercased target. Returns the summed score or null if any token is
 * missing. Tokens appearing in the typed order earn a bonus, so `restaurant widget css` ranks
 * `restaurant-widget.css` above `css-restaurant-widget.tpl`. */
function score_target(/** @type string[] */ tokens, /** @type string */ target, /** @type string */ target_lower) {
	if (! tokens.length)
		return 0
	let total = 0
	for (let token of tokens) {
		let s = subsequence_match(token, target, target_lower)
		if (s === null)
			return null
		total += s
	}
	if (tokens.length > 1 && tokens_in_order(tokens, target_lower))
		total += tokens.length * 25
	return total
}

/** Last typed query per mode, used to honour workbench.quickOpen.preserveInput like VS Code's own
 * pickers. Module-level: the picker is recreated on every invocation. */
const last_input_by_mode = new Map()

/** Item buttons of a history hit: its commit's details (not for branch-only code, whose "commit" is just the
 * tip) and, when installed, the commit/branch in GitLens. */
const commit_button = (/** @type {import('./vcs-history').VcsInfo} */ vcs, /** @type string */ abs_path) => {
	let root = abs_path.slice(0, -vcs.rel.length - 1)
	let buttons = []
	if (vcs.kind !== KIND_BRANCH)
		buttons.push({ iconPath: new vscode.ThemeIcon('git-commit'), tooltip: 'Open commit details', _command: 'search++.openCommitDetails', _arg: { g: vcs.git_dir, h: vcs.hash } })
	if (gitlens_available())
		buttons.push(vcs.kind === KIND_BRANCH
			? { iconPath: new vscode.ThemeIcon('link-external'), tooltip: 'Open branch in GitLens', _command: 'search++.openBranchInGitLens', _arg: { branch: vcs.ref, root } }
			: { iconPath: new vscode.ThemeIcon('link-external'), tooltip: 'Open commit in GitLens', _command: 'search++.openCommitInGitLens', _arg: { g: vcs.git_dir, h: vcs.hash, root } })
	return buttons.length ? { buttons } : {}
}

/**
 * A capable "Go to File" style quick picker with three modes, switched by the first typed character:
 * - (default) fuzzy file-name search over every indexed file (incl. binary ones). `:line` suffix supported.
 * - `@` plain-text search within the currently active editor (live preview).
 * - `#` full-text search across the whole workspace (uses the index).
 * @param {IndexerClient} indexer_client
 * @param {{mode?: 'file'|'text_in_file'|'text_in_workspace', recency?: import('./recency').RecencyStore, extension_uri?: import('vscode').Uri, history?: () => boolean, is_excluded?: (path:string) => boolean, is_content_excluded?: (path:string) => boolean}} [options]
 */
async function show_file_picker(indexer_client, { mode, recency, extension_uri, history = () => false, is_excluded = () => false, is_content_excluded = is_excluded } = {}) {
	let t_open = Date.now()
	let first_render_logged = false
	if (extension_uri)
		ensure_icons(extension_uri)
	let roots = workspace_roots()
	let folder_list = (vscode.workspace.workspaceFolders || []).map(f => ({ name: f.name, path: f.uri.path }))
	let qp = vscode.window.createQuickPick()
	qp.matchOnDescription = false
	qp.matchOnDetail = false
	// We rank items ourselves (all use alwaysShow); stop VS Code re-sorting them by label-vs-input
	// score, which otherwise tie-breaks alphabetically and buries our recency/mtime order.
	// `sortByLabel` exists at runtime but is missing from our pinned @types/vscode.
	;(/** @type {any} */ (qp)).sortByLabel = false // eslint-disable-line no-extra-parens
	let combined = (mode || 'file') === 'file' && !! vscode.workspace.getConfiguration().get('search++.combinedFilePicker')
	qp.placeholder = mode === 'text_in_file'
		? 'Search text in the current file'
		: mode === 'text_in_workspace'
			? 'Search text across the workspace'
			: combined
				? 'Search files by name and text across the workspace. Prefix @ = text in current file, # = text only'
				: 'Search files by name. Prefix @ = text in current file, # = text in workspace'
	let preserve_input = !! vscode.workspace.getConfiguration().get('workbench.quickOpen.preserveInput')
	let input_key = mode || 'file'
	if (preserve_input)
		qp.value = last_input_by_mode.get(input_key) || ''

	let preview_editor = vscode.window.activeTextEditor
	let original_selection = preview_editor?.selection
	let accepted = false

	// Open editors the index doesn't list — untitled buffers and files opened from outside the workspace
	// (in-workspace files, dirty or not, are indexed) — so the picker can jump to them too.
	/** @type {{path:string, uri:string, base:string, mtime:number}[]} */
	let extra_docs = []
	let in_workspace = (/** @type string */ p) => roots.some(r => p === r || p.startsWith(r + '/'))
	let seen_paths = new Set()
	for (let doc of vscode.workspace.textDocuments) {
		let scheme = doc.uri.scheme
		if (scheme !== 'file' && scheme !== 'untitled')
			continue
		if (scheme === 'file' && in_workspace(doc.uri.path))
			continue
		let p = doc.uri.path
		if (seen_paths.has(p))
			continue
		seen_paths.add(p)
		extra_docs.push({ path: p, uri: doc.uri.toString(), base: basename(p) || 'Untitled', mtime: Date.now() / 1000 })
	}
	let extra_uri_by_path = new Map(extra_docs.map(d => [d.path, d.uri]))

	/** @type {NodeJS.Timeout|null} */
	let search_debounce = null
	let workspace_token = 0
	let file_token = 0
	let files_running = false
	/** @type {string|null} */
	let files_pending = null
	// combined mode: file results, then workspace text results below a separator
	/** @type {any[]} */
	let file_items = []
	/** @type {any[]} */
	let text_items = []
	let show_combined = () => {
		set_items(text_items.length ? [...file_items, { label: 'text in workspace', kind: vscode.QuickPickItemKind.Separator }, ...text_items] : file_items)
	}
	// Late git history results re-render the list: keep a row the user has already arrowed to.
	let set_items = (/** @type {any[]} */ items) => {
		let active = /** @type {any} */ (qp.activeItems[0]) // eslint-disable-line no-extra-parens
		let moved = active && active !== qp.items[0]
		qp.items = items
		if (moved) {
			let same = items.find(i => i.label === active.label && i.description === active.description)
			if (same)
				qp.activeItems = [same]
		}
	}
	// git history queries run on their own worker, one lane each so neither drops the other's latest query
	let file_history_lane = latest_wins()
	let text_lane = latest_wins()
	let text_history_lane = latest_wins()

	let update_files = async (/** @type string */ query) => {
		let my_token = ++file_token
		/** @type {number|null} */
		let line_no = null
		let m = query.match(/^(.*):(\d+)$/)
		if (m) {
			query = m[1] || ''
			line_no = parseInt(m[2] || '', 10)
		}
		let tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)

		let render = (/** @type {{p:string, base:string, rel:string, vcs?:import('./vcs-history').VcsInfo}[]} */ rows) => {
			if (my_token !== file_token)
				return
			file_items = rows.slice(0, 500).map(({ p, base, vcs }) => vcs
				? {
					label: `$(${vcs_codicon(vcs)}) [${vcs_label(vcs)}] ${base}`,
					description: [describe_dir(p, folder_list), 'git history'].filter(Boolean).join(' \u2022 '),
					iconPath: file_icon(p),
					alwaysShow: true,
					...commit_button(vcs, p),
					_action: { type: 'open', path: p, line: line_no, uri: revision_uri(vcs, p).toString() },
				}
				: {
					label: base,
					description: describe_dir(p, folder_list),
					iconPath: file_icon(p),
					alwaysShow: true,
					_action: { type: 'open', path: p, line: line_no, uri: extra_uri_by_path.get(p) },
				})
			if (combined)
				show_combined()
			else
				set_items(file_items)
			if (! first_render_logged) {
				first_render_logged = true
				log_debug(`file picker: first results ${Date.now() - t_open}ms after open`)
			}
		}

		if (! tokens.length) {
			// no query: recently-opened files first (within the recency window), then the cached default order
			let t0 = Date.now()
			if (! default_order_cache)
				await refresh_default_order(indexer_client)
			if (my_token !== file_token)
				return
			let seen = new Set(extra_docs.map(d => d.path))
			let rows = extra_docs.map(d => ({ p: d.path, base: d.base, rel: d.path }))
			let add = (/** @type string */ p) => {
				if (seen.has(p))
					return
				seen.add(p)
				rows.push({ p, base: basename(p), rel: relativize(p, roots) })
			}
			// the recency store is global across workspaces
			for (let p of recency ? recency.recent(recency_ranking_window_ms) : [])
				if (rows.length < 500 && in_workspace(p) && existsSync(p))
					add(p)
			for (let p of default_order_cache || [])
				if (rows.length < 500)
					add(p)
			render(rows)
			log_debug(`file picker: empty query, showing ${rows.length} in ${Date.now() - t0}ms${default_order_stale ? ' (default order stale, refresh pending)' : ''}`)
			return
		}

		// SQL prefilters to the subsequence-matchable set (lossless superset of the JS matcher), so the
		// full per-file scan runs in C on the worker thread and JS only ranks the small candidate set.
		// Deleted paths from git history come from another worker and are merged in whenever they arrive.
		/** @type {{path:string, mtime:number}[]|null} */
		let candidates = null
		/** @type {{path:string, vcs:import('./vcs-history').VcsInfo}[]|null} */
		let history_paths = history() ? null : []
		let t_rpc = Date.now()
		if (history_paths === null)
			file_history_lane(async () => {
				if (my_token !== file_token)
					return
				let found = await indexer_client.history_find_deleted_paths(tokens, 2000, roots).catch((/** @type any */ e) => { log_error('file picker: history paths failed', e); return [] })
				if (my_token !== file_token)
					return
				history_paths = found
				log_debug(`file picker: "${query}" \u2014 ${found.length} from git history in ${Date.now() - t_rpc}ms`)
				show()
			})
		try {
			candidates = await indexer_client.find_paths_fuzzy(tokens, 10000)
		} catch (e) {
			log_error('file picker: find_paths_fuzzy failed', e)
			return
		}
		if (my_token !== file_token)
			return
		log_debug(`file picker: "${query}" \u2014 ${candidates.length} candidate(s) in ${Date.now() - t_rpc}ms`)
		show()

		function show() {
			if (my_token !== file_token)
				return
			// open editors the index can't list still rank through the same scorer
			/** @type {{path:string, mtime:number, vcs?:import('./vcs-history').VcsInfo}[]} */
			let all_candidates = candidates || []
			if (extra_docs.length)
				all_candidates = all_candidates.concat(extra_docs.map(d => ({ path: d.path, mtime: d.mtime })))
			// deleted files from git history, unless the path exists again
			if (history_paths?.length) {
				let current = new Set(all_candidates.map(c => c.path))
				let exists_again = (/** @type string */ p) => candidates ? current.has(p) : existsSync(p)
				all_candidates = all_candidates.concat(history_paths.filter(h => ! exists_again(h.path) && ! is_excluded(h.path)).map(h => ({ path: h.path, mtime: h.vcs.date, vcs: h.vcs })))
			}
			score_and_render(all_candidates)
		}
		function score_and_render(/** @type {{path:string, mtime:number, vcs?:import('./vcs-history').VcsInfo}[]} */ all_candidates) {
			let t_score = Date.now()
			let scored = []
			// Only treat a basename subsequence match as a "filename match" (the +1000 tier) when it's
			// reasonably tight: at least half of an ideal contiguous, word-anchored match for these tokens.
			// Otherwise a long basename that merely happens to contain the tokens scattered across it
			// (e.g. `lang po .po` fuzzy-hitting `service.…testFailedDueActiveBookings.fail.html`) would
			// outrank genuine `lang/po/*.po` path matches.
			let min_base_score = 0.5 * tokens.reduce((s, t) => s + (6 * t.length - 1), 0)
			let query_len = tokens.reduce((s, t) => s + t.length, 0)
			for (let { path: p, mtime, vcs } of all_candidates) {
				let rel = relativize(p, roots)
				let base = basename(p)
				let base_lower = base.toLowerCase()
				// folder-qualified path so folder-name tokens (e.g. the workspace-folder name) are matchable
				let qrel = root_qualify(p, folder_list)
				let qrel_lower = qrel.toLowerCase()
				let base_score = score_target(tokens, base, base_lower)
				// filename matches rank above path-only matches; both fall back to the folder-qualified path
				let is_base_match = base_score !== null && base_score >= min_base_score
				let score = is_base_match ? /** @type {number} */ (base_score) + 1000 : score_target(tokens, qrel, qrel_lower) // eslint-disable-line no-extra-parens
				if (score !== null) {
					// Match-tightness tier — the PRIMARY ranking key (above vendor deprioritisation), so contiguous
					// substring matches decisively beat scattered subsequence ones. A strong match in vendor/ therefore
					// outranks a scattered one elsewhere (e.g. `vendor third client.php` surfaces the vendored Client.php);
					// vendor only sinks below an equally-tight non-vendor match. 3 = every token is a substring of the
					// basename, 2 = of the folder-qualified path, 1 = a tight subsequence of the basename, 0 = subsequence
					// of the path only. `score` still orders within a tier.
					let tier
					if (tokens.every(t => base_lower.includes(t)))
						tier = 3
					else if (tokens.every(t => qrel_lower.includes(t)))
						tier = 2
					else if (is_base_match)
						tier = 1
					else
						tier = 0
					if (vcs) // git history ranks one tier lower: an exact old name still beats a scattered current match
						tier = Math.max(0, tier - 1)
					// Reward matching a larger fraction of the basename so a full/near-full name match (`.env`
					// for ".env", `note` for "notes") outranks a longer submatch (`.env.production`, `NOTES.txt`)
					// even when the latter was modified more recently (coverage weight > mtime_bonus_max). A
					// short trailing file extension (<=4 chars) is excluded from the denominator so `NOTES.txt`
					// isn't penalised for `.txt`, while a long dotted suffix like `.production` still counts.
					let dot = base.lastIndexOf('.')
					let ext_len = base.length - dot - 1
					let cov_len = dot > 0 && ext_len >= 1 && ext_len <= 4 ? dot : base.length
					let coverage = is_base_match ? query_len / Math.max(1, cov_len) : 0
					let rec = recency && ! vcs ? recency.get(p) : 0
					// Heavily reward tokens that appear as a CONTIGUOUS substring (not a scattered subsequence):
					// a longer contiguous run is a far stronger match signal, so weight it by token length squared.
					// A subsequence-only token earns nothing here, keeping single-letter-spread matches a last
					// resort even within a tier.
					let contig_bonus = 0
					for (let token of tokens)
						if (base_lower.includes(token))
							contig_bonus += 200 + token.length * token.length * 30
						else if (qrel_lower.includes(token))
							contig_bonus += 80 + token.length * token.length * 12
					scored.push({ p, rel, base, vcs, tier, dep: is_deprioritized_path(p) ? 1 : 0, score: score + contig_bonus + coverage * 1000 + mtime_bonus(mtime) + recency_bonus(rec), recency: rec })
				}
			}
			// tighter tiers first, then non-vendor before vendor within a tier, then fine-grained score, then recency/length.
			scored.sort((a, b) => b.tier - a.tier || a.dep - b.dep || b.score - a.score || b.recency - a.recency || a.rel.length - b.rel.length)
			render(scored)
			log_debug(`file picker: "${query}" \u2014 ${all_candidates.length} candidate(s), ${scored.length} matched, showing ${Math.min(scored.length, 500)} \u2014 score+sort ${Date.now() - t_score}ms`)
		}
	}

	let update_text_in_file = (/** @type string */ query) => {
		let editor = preview_editor
		if (! editor) {
			qp.items = [{ label: 'No active editor', alwaysShow: true }]
			return
		}
		/** @type {any[]} */
		let items = []
		if (query) {
			let t0 = Date.now()
			// case pseudo-sensitivity: an uppercase letter in the query makes matching case-sensitive
			let case_sensitive = query.toLowerCase() !== query
			let needle = case_sensitive ? query : query.toLowerCase()
			let doc = editor.document
			for (let i = 0; i < doc.lineCount; i++) {
				let text = doc.lineAt(i).text
				let col = (case_sensitive ? text : text.toLowerCase()).indexOf(needle)
				if (col !== -1) {
					items.push({
						label: text.trim() || '(blank line)',
						description: ':' + (i + 1),
						iconPath: new vscode.ThemeIcon('list-selection'),
						alwaysShow: true,
						_action: { type: 'reveal_editor', line: i, col },
					})
					if (items.length >= 2000)
						break
				}
			}
			log_debug(`text-in-file: "${query}"${case_sensitive ? ' (case-sensitive)' : ''} \u2014 ${items.length} match(es) in ${doc.lineCount} line(s), ${Date.now() - t0}ms`)
		}
		qp.items = items
	}

	/** Workspace text matches (and git history lines / commit messages), best first. Current and history
	 * results run on separate workers; `on_items` gets the merged list whenever either half arrives. */
	let text_in_workspace = (/** @type string */ query, /** @type number */ limit, /** @type {() => boolean} */ is_current, /** @type {(items:any[], done:boolean) => void} */ on_items) => {
		let t0 = Date.now()
		// case pseudo-sensitivity: an uppercase letter in the query makes matching case-sensitive
		let case_sensitive = query.toLowerCase() !== query
		/** @type {{path:string, matches:{line_number:number, line_text:string, score?:number}[]}[]|null} */
		let results = null
		/** @type {{lines:{path:string, matches:{line_number:number, line_text:string, score?:number, vcs:import('./vcs-history').VcsInfo}[]}[], commits:Awaited<ReturnType<typeof indexer_client.history_search_commits>>}|null} */
		let hist = history() ? null : { lines: [], commits: [] }
		let emit = () => {
			if (! is_current())
				return
			let current = results || []
			// history lines still present unchanged in the current file (e.g. removed by a revert, re-added later) aren't history
			let live = new Set(current.flatMap(r => r.matches.map(m => r.path + '\n' + m.line_text.trim())))
			// one flat list, best lines first (the stable sort keeps the indexer's file ranking as tiebreak);
			// git history lines rank one tier (1e7) lower, commit messages at the lowest full-match tier
			let entries = [
				...current.flatMap(r => r.matches.map(match => ({
					score: match.score || 0,
					item: {
						label: match.line_text.trim() || '(blank line)',
						description: relativize(r.path, roots) + ':' + match.line_number,
						iconPath: file_icon(r.path),
						alwaysShow: true,
						_action: { type: 'open', path: r.path, line: match.line_number },
					},
				}))),
				...(hist?.lines || []).filter(r => ! is_content_excluded(r.path)).flatMap(r => r.matches.filter(match => ! live.has(r.path + '\n' + match.line_text.trim())).map(match => ({
					score: (match.score || 0) - 1e7,
					item: {
						label: `$(${vcs_codicon(match.vcs)}) [${vcs_label(match.vcs)}] ${match.line_text.trim()}`,
						description: relativize(r.path, roots) + ':' + match.line_number + ' \u2022 git history',
						iconPath: file_icon(r.path),
						alwaysShow: true,
						...commit_button(match.vcs, r.path),
						_action: { type: 'open', path: r.path, line: match.line_number, uri: revision_uri(match.vcs, r.path).toString() },
					},
				}))),
				...(hist?.commits || []).flatMap(c => c.matches.map(match => ({
					score: 1e7,
					item: {
						label: `[${short_hash(c.hash)} at ${format_date(c.date)}] ${match.line_text.trim()}`,
						description: c.author + ' \u2022 ' + (c.kind === KIND_STASH ? c.ref || 'stash' : 'commit message'),
						iconPath: new vscode.ThemeIcon(c.kind === KIND_STASH ? 'git-stash' : 'git-commit'),
						alwaysShow: true,
						_action: { type: 'open', path: '', line: match.line_number, uri: commit_uri(c.git_dir, c.hash, c.subject).toString() },
					},
				}))),
			].sort((a, b) => b.score - a.score)
			/** @type {any[]} */
			let items = entries.slice(0, limit).map(e => e.item)
			log_debug(`text-in-workspace: "${query}" — ${results ? results.length : 'pending'} file(s), ${hist ? `${hist.lines.length} history file(s), ${hist.commits.length} commit(s)` : 'history pending'} -> ${items.length} item(s) after ${Date.now() - t0}ms`)
			on_items(items, results !== null && hist !== null)
		}
		text_lane(async () => {
			if (! is_current())
				return
			let found = await indexer_client.search_lines(query, limit, { roots, case_sensitive }).catch((/** @type any */ e) => {
				log_error('file picker workspace search failed', e)
				return { results: [], has_more: false }
			})
			results = found.results
			emit()
		})
		if (! hist)
			text_history_lane(async () => {
				if (! is_current())
					return
				let [lines, commits] = await Promise.all([
					indexer_client.history_search_lines(query, 300, { roots, case_sensitive }).catch(() => ({ results: [], has_more: false })),
					indexer_client.history_search_commits(query, 50, { case_sensitive, roots }).catch(() => []),
				])
				hist = { lines: lines.results, commits }
				emit()
			})
	}

	let update_text_in_workspace = (/** @type string */ query) => {
		workspace_token++
		let my_token = workspace_token
		if (search_debounce)
			clearTimeout(search_debounce)
		if (! query.trim()) {
			qp.items = []
			qp.busy = false
			return
		}
		qp.busy = true
		search_debounce = setTimeout(() => text_in_workspace(query, 2000, () => my_token === workspace_token, (items, done) => {
			set_items(items)
			if (done)
				qp.busy = false
		}), 10)
	}

	// combined mode: text results for the file query (minus a `:line` suffix); the trigram index needs 3+ chars
	let update_combined_text = (/** @type string */ value) => {
		workspace_token++
		let my_token = workspace_token
		if (search_debounce)
			clearTimeout(search_debounce)
		text_items = []
		let query = value.replace(/:\d+$/, '').trim()
		if (query.length < 3) {
			qp.busy = false
			return
		}
		qp.busy = true
		search_debounce = setTimeout(() => text_in_workspace(query, 300, () => my_token === workspace_token, (items, done) => {
			text_items = items
			show_combined()
			if (done)
				qp.busy = false
		}), 100)
	}

	// Single-flight: never run two update_files bodies at once. Keystrokes arriving mid-run collapse
	// into files_pending (latest wins), so the in-flight search yields to the newest query when it ends.
	let run_files = async (/** @type string */ value) => {
		files_running = true
		try {
			await update_files(value)
		} finally {
			files_running = false
			if (files_pending !== null) {
				let next = files_pending
				files_pending = null
				run_files(next)
			}
		}
	}

	// No debounce: run_files is single-flight, so keystrokes during a run collapse into one pending query.
	let schedule_files = (/** @type string */ value) => {
		if (files_running)
			files_pending = value
		else
			run_files(value)
	}

	let update = () => {
		let value = qp.value
		if (value.startsWith('@')) {
			file_token++ // drop in-flight file/text renders of the previous mode
			workspace_token++
			return update_text_in_file(value.slice(1))
		}
		if (value.startsWith('#')) {
			file_token++
			return update_text_in_workspace(value.slice(1))
		}
		if (mode === 'text_in_file')
			return update_text_in_file(value)
		if (mode === 'text_in_workspace')
			return update_text_in_workspace(value)
		if (combined)
			update_combined_text(value)
		return schedule_files(value)
	}

	qp.onDidChangeValue(update)

	qp.onDidChangeActive((items) => {
		let item = /** @type any */ (items[0]) // eslint-disable-line no-extra-parens
		if (! item || ! item._action || item._action.type !== 'reveal_editor' || ! preview_editor)
			return
		let pos = new vscode.Position(item._action.line, Math.max(0, item._action.col))
		preview_editor.selection = new vscode.Selection(pos, pos)
		preview_editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter)
	})

	qp.onDidTriggerItemButton(e => {
		let button = /** @type {any} */ (e.button) // eslint-disable-line no-extra-parens
		if (! button._command)
			return
		accepted = true
		qp.hide()
		vscode.commands.executeCommand(button._command, button._arg)
	})

	qp.onDidAccept(async () => {
		let item = /** @type any */ (qp.selectedItems[0]) // eslint-disable-line no-extra-parens
		if (! item || ! item._action)
			return qp.hide()
		accepted = true
		let action = item._action
		if (action.type === 'reveal_editor')
			// preview already moved the cursor; just close and keep it
			return qp.hide()
		qp.hide()
		let editor = await vscode.window.showTextDocument(action.uri ? vscode.Uri.parse(action.uri) : vscode.Uri.file(action.path))
		if (action.line) {
			let pos = new vscode.Position(action.line - 1, 0)
			editor.selection = new vscode.Selection(pos, pos)
			editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter)
		}
	})

	qp.onDidHide(() => {
		// restore the editor if the user cancelled after we moved the cursor for preview
		if (! accepted && preview_editor && original_selection)
			preview_editor.selection = original_selection
		// Only remember the query when the user actually submitted it; cancelling keeps the previous value.
		if (preserve_input && accepted)
			last_input_by_mode.set(input_key, qp.value)
		qp.dispose()
	})

	update()
	qp.show()
}

module.exports.show_file_picker = show_file_picker

let format_age = (/** @type number */ mtime_s) => {
	let s = Math.max(0, Date.now() / 1000 - mtime_s)
	if (s < 60)
		return 'just now'
	for (let [unit, secs] of /** @type {[string, number][]} */ ([['y', 31536000], ['d', 86400], ['h', 3600], ['min', 60]])) // eslint-disable-line no-extra-parens
		if (s >= secs)
			return Math.floor(s / secs) + unit + ' ago'
	return ''
}

/** Lists the 1000 most recently modified indexed files, newest first; typing filters without reordering. */
module.exports.show_recently_modified = async (/** @type IndexerClient */ indexer_client, /** @type {{include_ignored:boolean, extension_uri?:import('vscode').Uri}} */ { include_ignored, extension_uri }) => {
	if (extension_uri)
		ensure_icons(extension_uri)
	let folder_list = (vscode.workspace.workspaceFolders || []).map(f => ({ name: f.name, path: f.uri.path }))
	let qp = vscode.window.createQuickPick()
	qp.matchOnDescription = true
	;(/** @type {any} */ (qp)).sortByLabel = false // eslint-disable-line no-extra-parens
	qp.placeholder = include_ignored ? 'Recently modified files (including ignored)' : 'Recently modified files'
	qp.busy = true
	qp.onDidHide(() => qp.dispose())
	qp.onDidAccept(() => {
		let item = /** @type {any} */ (qp.selectedItems[0]) // eslint-disable-line no-extra-parens
		qp.hide()
		if (item?._path)
			vscode.commands.executeCommand('vscode.open', vscode.Uri.file(item._path))
	})
	qp.show()
	try {
		let files = await indexer_client.recent_files(1000, include_ignored)
		qp.items = files.map(({ path: p, mtime }) => ({
			label: basename(p),
			description: describe_dir(p, folder_list) + ' · ' + format_age(mtime),
			iconPath: file_icon(p),
			_path: p,
		}))
	} catch (e) {
		log_error('recently modified: recent_files failed', e)
	} finally {
		qp.busy = false
	}
}
// The indexed file set or mtimes changed: keep serving the current default order, refresh it shortly.
module.exports.mark_file_list_stale = (/** @type IndexerClient */ indexer_client) => {
	default_order_stale = true
	if (default_order_refresh_timer)
		clearTimeout(default_order_refresh_timer)
	default_order_refresh_timer = setTimeout(() => {
		default_order_refresh_timer = null
		refresh_default_order(indexer_client)
	}, 1000)
}
// Warm the default order so the next Ctrl+P is instant. Call after each scan.
module.exports.prefetch_default_order = (/** @type IndexerClient */ indexer_client) => refresh_default_order(indexer_client)
