// Host-side helpers shared by the search view, Ctrl+T and the file picker for git history entries:
// the uris of our read-only revision/commit documents and the inline "deleted in ... at ..." labels.
let vscode = require('vscode')
const { KIND_STASH, KIND_BRANCH } = require('./vcs-history')

const VCS_SCHEME = 'searchpp-vcs'

/** @typedef {import('./vcs-history').VcsInfo} VcsInfo */

const short_hash = (/** @type string */ hash) => hash.slice(0, 7)
const format_date = (/** @type number */ unix_s) => new Date(unix_s * 1000).toISOString().slice(0, 10)

/** e.g. `deleted in abc1234 at 2025-03-02`, `on feature/x at …` (branch-only code), or like `git stash list`:
 * `stash@{0}: On main: "wip" at 2025-03-02 in abc1234` */
function vcs_label(/** @type VcsInfo */ vcs) {
	if (vcs.kind === KIND_BRANCH)
		return `on ${vcs.ref} at ${format_date(vcs.date)}`
	if (vcs.kind !== KIND_STASH)
		return `deleted in ${short_hash(vcs.hash)} at ${format_date(vcs.date)}`
	// stash subjects: `On <branch>: <message>`, or `WIP on <branch>: <hash> <HEAD subject>` without a message
	let m = /^((?:WIP o|O)n [^:]+): (.*)$/s.exec(vcs.subject || '')
	let what = m ? `${m[1]}: "${m[2]}"` : `"${vcs.subject || ''}"`
	return `${vcs.ref || 'stash'}: ${what} at ${format_date(vcs.date)} in ${short_hash(vcs.hash)}`
}

/** Codicon id for a history hit: stash, branch, or deleted (history) */
const vcs_codicon = (/** @type VcsInfo */ vcs) => vcs.kind === KIND_STASH ? 'git-stash' : vcs.kind === KIND_BRANCH ? 'git-branch' : 'history'

/** The file as it was right before the commit deleted the line/file (or as stashed / at the branch tip). The
 * label is part of the path so the tab reads `file.js [on feature/x at …]`; see revision_language. */
function revision_uri(/** @type VcsInfo */ vcs, /** @type string */ abs_path) {
	let rev = vcs.kind === KIND_STASH || vcs.kind === KIND_BRANCH ? vcs.hash : vcs.hash + '^'
	let title = `${abs_path} [${vcs_label(vcs).replaceAll('/', '\u2215')}]` // division slash: '/' would split the name
	let root = abs_path.endsWith('/' + vcs.rel) ? vscode.Uri.from({ scheme: 'file', path: abs_path.slice(0, -vcs.rel.length - 1) }).fsPath : undefined
	return vscode.Uri.from({ scheme: VCS_SCHEME, path: title, query: JSON.stringify({ g: vcs.git_dir, r: rev, p: vcs.rel, w: root }) })
}

/** @type {{by_ext:Map<string, string>, by_name:Map<string, string>}|null} */
let language_table = null

/** Language of a revision document by its real file name, which VS Code can't detect since the path carries
 * the label. From `files.associations` (`*.ext` / exact names) and the installed language contributions. */
function revision_language(/** @type {vscode.Uri} */ uri) {
	let rel = JSON.parse(uri.query).p
	if (typeof rel !== 'string')
		return null
	if (! language_table) {
		language_table = { by_ext: new Map(), by_name: new Map() }
		for (let ext of vscode.extensions.all)
			for (let lang of ext.packageJSON?.contributes?.languages || []) {
				for (let e of lang.extensions || [])
					if (! language_table.by_ext.has(e.toLowerCase()))
						language_table.by_ext.set(e.toLowerCase(), lang.id)
				for (let f of lang.filenames || [])
					language_table.by_name.set(f.toLowerCase(), lang.id)
			}
	}
	let name = rel.slice(rel.lastIndexOf('/') + 1).toLowerCase()
	/** @type {Record<string, string>} */
	let associations = vscode.workspace.getConfiguration('files').get('associations') || {}
	let by_name = Object.entries(associations).find(([k]) => k.toLowerCase() === name)?.[1] || language_table.by_name.get(name)
	if (by_name)
		return by_name
	// longest extension first, e.g. `.d.ts` before `.ts`
	for (let i = name.indexOf('.'); i !== -1; i = name.indexOf('.', i + 1)) {
		let ext = name.slice(i)
		let id = Object.entries(associations).find(([k]) => k.toLowerCase() === '*' + ext)?.[1] || language_table.by_ext.get(ext)
		if (id)
			return id
	}
	return null
}

/** A commit details document (hash, author, dates, message, changed files). */
function commit_uri(/** @type string */ git_dir, /** @type string */ hash, /** @type string */ subject) {
	let title = (short_hash(hash) + ' ' + subject).replace(/[/\\]/g, '_').slice(0, 80)
	return vscode.Uri.from({ scheme: VCS_SCHEME, path: '/' + title, query: JSON.stringify({ g: git_dir, c: hash }) })
}

module.exports = { VCS_SCHEME, short_hash, format_date, vcs_label, vcs_codicon, revision_uri, revision_language, commit_uri }
