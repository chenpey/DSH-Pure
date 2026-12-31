/**
 * Redaction rule pack loading, integrity verification and text/JSON sanitizing
 * for the EasyDev guard.
 *
 * `guards/redaction-rules.json` (+ `.sha256`) is the single rule source; every
 * helper here is synchronous and free of Host/Cordis dependencies.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { isPlainObject, isRecord } from '../lib/shared.js'
import { hasInlineAllowMarker } from './waiver.js'

const PACK_FILE = fileURLToPath(new URL('../../guards/redaction-rules.json', import.meta.url))
const HASH_FILE = fileURLToPath(new URL('../../guards/redaction-rules.sha256', import.meta.url))

const CHUNK_SIZE = 32768
const CHUNK_OVERLAP = 4096

/**
 * The gateway (Magpie) reversible placeholder shape. The local guard never mints it —
 * it only recognises it so redaction skips placeholders instead of re-eating them, and
 * so the write guard can refuse to bake an unrecoverable placeholder into a file.
 */
export const GATEWAY_PLACEHOLDER_RE = /\{\{[A-Z][A-Z0-9_]*_[a-z2-7]{8}\}\}/u
const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
const GATEWAY_PLACEHOLDER_SRC = '\\{\\{[A-Z][A-Z0-9_]*_[a-z2-7]{8}\\}\\}'

/**
 * Protected ranges: an already-redacted marker or a gateway placeholder. The marker branch
 * only accepts the rule names this pack can actually produce — a forged wrapper such as
 * `[REDACTED: <real key>]` must not buy a real secret an exemption. Deliberately NOT
 * `{{...}}`: a template variable such as `{{user_name}}` stays editable.
 */
const protectedSourceFor = names => (names.length === 0 ? '' : `\\[REDACTED:(?:${names.map(escapeRegExp).join('|')})\\]|`)
  + GATEWAY_PLACEHOLDER_SRC

// RFC 4880 / PEM line shapes used only by the unclosed-block fallback.
const PEM_ARMOR_HEADER_RE = /^[ \t]*[A-Za-z][A-Za-z0-9-]*:/u
// Leading Base64 body run of a line: space-separated segments are allowed (flattened log
// form) — first segment ≥16 chars, following segments ≥8. The rest of the line is judged
// separately, so a run glued to JSON punctuation still gets consumed without the
// punctuation being deleted.
// `=` is deliberately NOT part of the body class: an assignment line such as
// `DATABASEPASSWORD="…"` must never be eaten as key body. A padded tail is handled by the
// Base64-quantum padded line below.
const PEM_BODY_RUN_RE = /^[ \t]*[A-Za-z0-9+/]{16,}(?:[ \t]+[A-Za-z0-9+/]{8,})*/u
// A padded final Base64 token (`AbC=`, `QQ==`) must be a valid Base64 quantum (a multiple of
// four).
const PEM_PADDED_TOKEN_RE = /^[ \t]*(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{2}==)(?![A-Za-z0-9+/=])/u
/**
 * What may follow a padded Base64 token inside an unterminated block. End of line and closing
 * punctuation / a closing quote are always fine. Anything else — a truncation marker
 * (`[truncated]`, `(…)`, `#…`, `...`) or a trailing logfmt / mapping field
 * (`timestamp=2026`, `host: prod`, `service.name=auth`) — is only accepted when the token
 * itself carries the Base64 signal, so an assignment key such as `KEY=` / `myToken=` is
 * never mistaken for a padded tail. `key= "secret"`, `user:pass` and `k==v` are never
 * boundaries: those lines must survive for the contextual / env rules to redact the value.
 */
function pemTailBoundaryOk(tail, token) {
  if (/^[ \t]*$/u.test(tail)) return true
  if (/^["']?$/u.test(tail)) return true
  // Closing punctuation / a closing quote followed by a structural separator or a new quoted
  // key (JSON `"…=","host":"example.com"}`) — but not an empty quoted value (`key=""`).
  if (/^["']?[\],})]+(?=[ \t]*(?:[:;]|["']|$)|[ \t]+[,}\]])/u.test(tail)) return true
  if (!pemTokenSignal(token)) return false
  const closing = /^["']?[\],})]*/u.exec(tail)[0]
  const rest = tail.slice(closing.length)
  return /^[ \t]*(?:\.{3}|…)/u.test(rest)
    // `util.inspect` / YAML flow style: a closing quote, whitespace, then the container close
    || (closing.length > 0 && /^[ \t]+[\]},)]+(?=[ \t]*(?:[,;}\])]|["']|$))/u.test(rest))
    // a non-string array element after the closing separator (`…=", 2026]`, `…={ok:true}`)
    || (closing.endsWith(',') && /^[ \t]*(?:[\[({]|-?\d|(?:true|false|null|None|True|False)\b)/u.test(rest))
    || /^[ \t]+(?:[\[({#]|[A-Za-z_][\w.-]*(?:=[^\s=]|:[ \t]+\S))/u.test(rest)
}
// Leading PGP checksum token (`=CRC`): four Base64 chars after `=`, not followed by more
// Base64. Matching it as a leading token keeps a checksum glued to JSON punctuation
// (`=AbCd"}`) consumed while the punctuation survives.
const PEM_CHECKSUM_RUN_RE = /^[ \t]*=[A-Za-z0-9+/]{4}(?![A-Za-z0-9+/=])/u

/**
 * A line's leading Base64 run only counts as PEM body when it carries a Base64 signal:
 * it contains a non-letter (digit / `+` / `/` / `=`) or is already 40+ chars long. Plain short
 * identifiers and log words that happen to follow an unclosed body (`UnrecoverableError
 * occurred`, `someVeryLongVariableName = foo`) are therefore not swallowed.
 */
function matchPemBodyRun(content) {
  const run = PEM_BODY_RUN_RE.exec(content)
  if (!run) return undefined
  const core = run[0].replace(/[ \t]+/gu, '')
  return /[^A-Za-z]/u.test(core) || core.length >= 40 ? run : undefined
}

// A whole token is a valid Base64 quantum only when its length is a multiple of four
// (`xx==` / `xxx=`).
const PEM_QUANTUM_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{2}==)$/u

// A leading Base64 token carries the body signal when, padding stripped, it contains a
// non-letter (digit / `+` / `/`) or is already 40+ chars long.
function pemTokenSignal(token) {
  const core = token.replace(/[ \t]+/gu, '').replace(/=+$/u, '')
  return /[^A-Za-z]/u.test(core) || core.length >= 40
}

// Contextual-secret value rejections (never secret-shaped values). A path only counts as
// a path when its last segment carries a file extension, so a slash-bearing Base64 secret
// (`Ab1/Cd2...`, no dot) is still redacted instead of being waved through.
const URL_RE = /^https?:\/\//iu
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
const PATH_PREFIX_RE = /^(?:\/|~\/|\.\/|\.\.\/|[A-Za-z]:[\\/])/u
const PATH_SEGMENTS_RE = /^[\w.-]+(?:\/[\w.-]+)*\.[A-Za-z][A-Za-z0-9]{0,7}$/u
// Only a complete variable reference counts: `$VAR` / `${VAR}` / `${VAR:-x}` optionally
// followed by a path separator. Password hashes (`$2b$12$…`, `$argon2id$v=19$…`, `$y$j9T$…`,
// `$P@ss…`) are not variable references and stay redactable.
const VARIABLE_REF_RE = /^\$(?:\{[A-Za-z_][A-Za-z0-9_]*(?:[:?+-][^}]*)?\}|[A-Za-z_][A-Za-z0-9_]*)(?:[/\\]|$)/u

function compileRule(pattern) {
  if (!isPlainObject(pattern) || typeof pattern.name !== 'string' || typeof pattern.regex !== 'string') {
    throw new Error('easydev redaction rule has invalid shape')
  }
  const flags = typeof pattern.flags === 'string' ? pattern.flags : ''
  return Object.freeze({
    name: pattern.name,
    regex: new RegExp(pattern.regex, flags),
  })
}

// Bare (unquoted) contextual value, in priority order:
//  1. `${…}` keeps its closing brace so variable references are recognised whole; the body
//     may not cross whitespace, quotes or `,`/`;`/`)`/`]`, so a later `}` cannot be borrowed
//     to excuse an unterminated reference;
//  2. `$IDENT` followed by a value/structural boundary (a real variable reference);
//  3. a PHC password-hash string only (`$alg$` + optional `k=v,k=v` parameter list +
//     `$salt$hash`), so an unquoted argon2/bcrypt/yescrypt/pbkdf2 value with commas is
//     redacted whole without ever reaching the next `key=value` pair;
//  4. any other `$`-prefixed value, up to the first structural character;
//  5. an ordinary bare value, stopping at `)`/`]` so `foo(token=…)` keeps its paren.
const CONTEXTUAL_BARE_VALUE_SRC = [
  String.raw`\$\{[A-Za-z_][A-Za-z0-9_]*(?:[:?+-][^}\s'",;)\]\r\n]*)?\}[^\s'",;)}\]]*`,
  String.raw`\$[A-Za-z_][A-Za-z0-9_]*(?=[/\\\s'",;)}\]]|$)[^\s'",;)}\]]*`,
  String.raw`\$[A-Za-z0-9-]+\$(?:[A-Za-z0-9._-]+=[A-Za-z0-9./_+-]*(?:,[A-Za-z0-9._-]+=[A-Za-z0-9./_+-]*)*\$)*[^\s'",;)}\]]*`,
  String.raw`\$[^\s'",;)}\]]+`,
  String.raw`[^\s'",;)}\]]+`,
].join('|')

/**
 * `contextualSecret` is a key-name driven validator rather than a plain regex rule: the
 * thresholds (`minLength`) and the placeholder word list (`ignoreValues`) come from the
 * rule pack, while the value shape predicates (URL / UUID / file path / "contains a digit
 * or mixes lower and upper case") are code in this file.
 */
function compileContextualSecret(spec) {
  if (!isPlainObject(spec) || typeof spec.name !== 'string' || spec.name.length === 0) {
    throw new Error('easydev contextual secret rule has invalid shape')
  }
  // The name becomes the `[REDACTED:<name>]` marker, which must keep the protected-range
  // shape (`[REDACTED:[^\]]+]`).
  if (/[[\]]/u.test(spec.name)) {
    throw new Error('easydev contextual secret name must not contain brackets')
  }
  if (!Array.isArray(spec.keyNames) || spec.keyNames.length === 0
    || spec.keyNames.some(name => typeof name !== 'string' || name.length === 0)) {
    throw new Error('easydev contextual secret keyNames are invalid')
  }
  // A capturing group inside a key name would shift the value capture indices below.
  if (spec.keyNames.some(name => /\((?!\?:)/u.test(name))) {
    throw new Error('easydev contextual secret keyNames must not contain capturing groups')
  }
  if (!Number.isInteger(spec.minLength) || spec.minLength < 1) {
    throw new Error('easydev contextual secret minLength is invalid')
  }
  // An empty ignore prefix would make `startsWith('')` true for every value and silently
  // disable the rule, so reject it.
  if (!Array.isArray(spec.ignoreValues)
    || spec.ignoreValues.some(value => typeof value !== 'string' || value.length === 0)) {
    throw new Error('easydev contextual secret ignoreValues are invalid')
  }
  // Key-name boundary: `.` is allowed in front so member key names (`this.api_key`,
  // `config.<key>`) are covered. `_` and `-` stay excluded from the lookbehind (they would
  // let every position inside a long `-`/`_`/base64url run restart the match → O(N²)
  // backtracking); instead the key group carries a bounded identifier prefix (`auth_token`,
  // `x-api-key`, `db_<key>`). The bare value stops at `)`/`]` so `foo(token=…)` keeps its
  // closing paren, but a `${…}` value keeps its closing brace so variable references are
  // recognised instead of being truncated and redacted.
  const source = `(?<![A-Za-z0-9_/-])(['"]?)((?:[A-Za-z0-9_-]{0,64}(?:${spec.keyNames.join('|')})))\\1([ \\t]*[:=][ \\t]*)`
    + `(?:'([^'\\n]+)'|"((?:\\\\.|[^"\\\\\\n])+)"|(${CONTEXTUAL_BARE_VALUE_SRC}))`
  return Object.freeze({
    name: spec.name,
    kind: 'contextual-secret',
    regex: new RegExp(source, 'giu'),
    minLength: spec.minLength,
    ignoreValues: Object.freeze([...spec.ignoreValues]),
  })
}

/**
 * Credential directory lists are single-sourced from the JSON pack: reject empty,
 * dotted, backslash or empty-segment entries once here so the downstream
 * path-guard, command-guard and git-snapshot consumers can trust the compiled
 * pack without repeating shape checks.
 */
function validateCredentialList(raw, field, { allowSlash = false } = {}) {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error(`easydev redaction pack ${field} is invalid`)
  const items = []
  for (const entry of raw) {
    if (typeof entry !== 'string') throw new Error(`easydev redaction pack ${field} is invalid`)
    const value = entry.trim().toLowerCase()
    if (value === '' || value.includes('\\') || value === '.' || value === '..') {
      throw new Error(`easydev redaction pack ${field} is invalid`)
    }
    if (!allowSlash) {
      if (value.includes('/')) throw new Error(`easydev redaction pack ${field} is invalid`)
      items.push(value)
      continue
    }
    const segments = value.split('/')
    if (segments.length < 2 || segments.some(segment => segment === '' || segment === '.' || segment === '..')) {
      throw new Error(`easydev redaction pack ${field} is invalid`)
    }
    items.push(segments)
  }
  return items
}

/**
 * Compile the `sensitiveDir` regex from the three JSON credential lists so the
 * hand-written rule in the pack cannot drift from the lists path-guard uses.
 */
function compileSensitiveDir(credentialDirs, homeOnlyDirs, credentialSubpaths) {
  const subpathStrings = credentialSubpaths.map(segments => segments.join('/'))
  const homeAlt = [...new Set([...credentialDirs, ...homeOnlyDirs, ...subpathStrings])]
    .sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0))
    .map(escapeRegExp)
    .join('|')
  const anyAlt = [...new Set([...credentialDirs, ...subpathStrings])]
    .sort()
    .map(escapeRegExp)
    .join('|')
  const source = '(?<![\\w.-])(?:(?:~[^/\\s"\']*|\\$\\{?HOME\\}?|/Users/[^/\\s"\']+|/home/[^/\\s"\']+)/(?:'
    + homeAlt + ')(?:/|\\b|\\s|$)|(?:\\.{1,2}/)*(?:' + anyAlt + ')/)'
  return Object.freeze({ name: 'credential-dir', regex: new RegExp(source, 'iu') })
}

export function loadRulePack({ packFile = PACK_FILE, hashFile = HASH_FILE } = {}) {
  const raw = readFileSync(packFile)
  const hashLine = readFileSync(hashFile, 'utf8').trim().split(/\s+/u)[0].toLowerCase()
  if (!/^[0-9a-f]{64}$/u.test(hashLine)) throw new Error('easydev redaction pack hash file is invalid')
  const digest = createHash('sha256').update(raw).digest('hex')
  if (digest !== hashLine) throw new Error('easydev redaction pack hash mismatch')
  const data = JSON.parse(raw.toString('utf8'))
  if (data.version !== '1' || !Array.isArray(data.fixedPrefixPatterns) || !Array.isArray(data.contextualPatterns)) {
    throw new Error('easydev redaction pack has an unsupported schema/version')
  }
  const fixed = data.fixedPrefixPatterns.map(compileRule)
  const contextual = data.contextualPatterns.map(compileRule)
  const credentialDirNames = validateCredentialList(data.credentialDirNames, 'credentialDirNames')
  const homeOnlyCredentialDirNames = validateCredentialList(data.homeOnlyCredentialDirNames, 'homeOnlyCredentialDirNames')
  const credentialSubpaths = validateCredentialList(data.credentialSubpaths, 'credentialSubpaths', { allowSlash: true })
  const contextualSecret = compileContextualSecret(data.contextualSecret)
  return Object.freeze({
    version: data.version,
    fixed,
    contextual,
    contextualSecret,
    local: [...fixed, contextualSecret, ...contextual],
    web: fixed,
    envFile: compileRule({ name: 'env-file', ...data.envFile }),
    sensitiveDir: compileSensitiveDir(credentialDirNames, homeOnlyCredentialDirNames, credentialSubpaths),
    credentialDirNames: new Set(credentialDirNames),
    homeOnlyCredentialDirNames: new Set(homeOnlyCredentialDirNames),
    credentialSubpaths: Object.freeze(credentialSubpaths.map(segments => Object.freeze([...segments]))),
    safeCredentialPaths: data.safeCredentialPaths ?? {},
  })
}

export function testRegex(regex, text) {
  regex.lastIndex = 0
  return regex.test(text)
}

/** Protected ranges (`[REDACTED:<Rule>]` / gateway placeholders) split the text into segments. */
function splitProtectedSegments(text, names) {
  const re = new RegExp(protectedSourceFor(names), 'gu')
  const segments = []
  let last = 0
  let match
  while ((match = re.exec(text)) !== null) {
    if (match[0].length === 0) {
      re.lastIndex++
      continue
    }
    if (match.index > last) {
      segments.push({ start: last, end: match.index, protected: false, text: text.slice(last, match.index) })
    }
    const end = match.index + match[0].length
    segments.push({ start: match.index, end, protected: true, text: match[0] })
    last = end
  }
  if (last < text.length) {
    segments.push({ start: last, end: text.length, protected: false, text: text.slice(last) })
  }
  return segments
}

/** Only a hit lying entirely inside a protected range counts as already redacted. */
function isWithinProtected(segments, start, end) {
  return segments.some(segment => segment.protected && start >= segment.start && end <= segment.end)
}

export function findFixedSecret(text, pack) {
  if (typeof text !== 'string' || text.length === 0 || !pack) return undefined
  const names = [...pack.fixed, ...(pack.contextual ?? []), pack.contextualSecret]
    .filter(Boolean)
    .map(rule => rule.name)
  const protectedSegments = splitProtectedSegments(text, names).filter(segment => segment.protected)
  for (const rule of pack.fixed) {
    // Global copy: never advance the shared rule regex's `lastIndex`.
    const flags = rule.regex.flags.includes('g') ? rule.regex.flags : `${rule.regex.flags}g`
    const scan = new RegExp(rule.regex.source, flags)
    let match
    while ((match = scan.exec(text)) !== null) {
      if (match[0].length === 0) {
        scan.lastIndex++
        continue
      }
      // A hit fully inside a protected range is not a live secret: keep scanning so a
      // placeholder in front of a real key can never fail open. A hit that merely touches
      // or overlaps a protected range (e.g. a greedy connection string running into the
      // placeholder that follows it) is still a live secret and must be reported.
      if (isWithinProtected(protectedSegments, match.index, match.index + match[0].length)) continue
      return rule.name
    }
  }
  return undefined
}

/** Next line break, accepting both a real `\n` and the two-character JSON escape `\n`. */
function findLineBreak(text, from) {
  const newline = text.indexOf('\n', from)
  const escaped = text.indexOf('\\n', from)
  if (newline === -1 && escaped === -1) return undefined
  if (newline !== -1 && (escaped === -1 || newline < escaped)) return { index: newline, length: 1 }
  return { index: escaped, length: 2 }
}

/** Anchored END-marker scan starting at `scanFrom`; line-structure agnostic. */
/**
 * Closed-block END lookup. The END literal is derived from the BEGIN literal that actually
 * matched, and a later `-----BEGIN ` aborts the search: an unclosed block must never swallow
 * the text (or another key block) that follows it up to some unrelated END marker.
 */
function findClosedPemEnd(text, scanFrom, beginLiteral) {
  const endLiteral = beginLiteral.replace('BEGIN', 'END')
  const idx = text.indexOf(endLiteral, scanFrom)
  if (idx === -1) return undefined
  const nextBegin = text.indexOf('-----BEGIN ', scanFrom)
  if (nextBegin !== -1 && nextBegin < idx) return undefined
  return idx + endLiteral.length
}

/**
 * Unclosed-block fallback (RFC 4880 PGP armor): armor/PEM metadata lines, at most one
 * blank line, Base64 body lines (including a short padded final line) and an optional
 * `=CRC` line; stops at the first ordinary text/code line. Always consumes at least the
 * BEGIN marker.
 *
 * Body lines are matched as a leading Base64 *run* rather than as a whole line: a line
 * whose run is followed by other characters (a flattened `BEGIN <body> <body>` line, or a
 * JSON-stringified block whose last body line is glued to the closing `"}`) consumes only
 * the run, so the trailing punctuation survives and the block never leaks.
 */
function findUnclosedPemEnd(text, scanFrom, afterBegin) {
  let lastGood = afterBegin
  let sawBody = false
  let sawPadding = false
  let blankUsed = false
  let position = scanFrom
  while (position < text.length) {
    const lineBreak = findLineBreak(text, position)
    const lineEnd = lineBreak ? lineBreak.index : text.length
    const nextLineStart = lineBreak ? lineBreak.index + lineBreak.length : text.length
    // Strip a trailing CR in both the real and the JSON-escaped spelling.
    const content = text.slice(position, lineEnd).replace(/(?:\r|\\r)+$/u, '')

    // 1. After the padded final line of a block only a PGP `=CRC` line may follow.
    if (sawPadding) {
      const checksum = PEM_CHECKSUM_RUN_RE.exec(content)
      if (checksum) {
        lastGood = content.slice(checksum[0].length).trim() === '' ? lineEnd : position + checksum[0].length
      }
      break
    }

    // 2. A padded Base64 tail: a whole line, or a token followed by closing punctuation, a
    //    truncation marker or a trailing logfmt field. Before any body line the token must
    //    carry the Base64 signal so `KEY=` / `key=""` are not eaten; anything whose tail is
    //    not a padded-tail boundary (e.g. `KEY="value"`) falls through to step 3.
    const padded = PEM_PADDED_TOKEN_RE.exec(content)
    if (padded && (sawBody || pemTokenSignal(padded[0]))) {
      const tail = content.slice(padded[0].length)
      if (pemTailBoundaryOk(tail, padded[0])) {
        if (tail.trim() === '') {
          lastGood = lineEnd
          sawBody = true
          sawPadding = true
          if (!lineBreak) break
          position = nextLineStart
          continue
        }
        lastGood = position + padded[0].length
        break
      }
    }

    // 3. A leading Base64 run. An attached `=`/`==` — or a short padded continuation segment
    //    of a flattened run — counts as padding only when the run itself is a flattened
    //    multi-segment run or already long AND what follows the padding is a padded-tail
    //    boundary rather than an assignment value. Anything else is an assignment line
    //    (`KEY=value`, `key: value`) that must be left to the contextual / env rules so the
    //    key name survives; when a flattened run swallowed the first field of such a log
    //    line, back off to the last whitespace-separated segment and keep that prefix.
    const run = matchPemBodyRun(content)
    if (run) {
      const rest = content.slice(run[0].length)
      const trimmedRun = run[0].trim()
      const flattenOrLong = /[ \t]/u.test(trimmedRun) || trimmedRun.length >= 40
      const pad = /^={1,2}(?![A-Za-z0-9+/=])/u.exec(rest)?.[0]
      // An assignment / mapping separator, including compound keys whose run stopped at `_`
      // or `-` (e.g. `OAUTH2PRODUCTION_PASSWORD=…`: the run is `OAUTH2PRODUCTION`).
      const assignment = /^(?:[_-][A-Za-z0-9_-]*)?[ \t]*[:=]/u.test(rest)
      let end = run[0].length
      let assignmentLine = false
      if (pad !== undefined) {
        const paddedRun = trimmedRun.replace(/[ \t]+/gu, '') + pad
        // Only the trailing segment carries the Base64 signal of this tail — a flattened body
        // must not lend its own signal to a `4k+3` key name that ends the run.
        const tailSegment = trimmedRun.slice(trimmedRun.search(/\S+$/u)) + pad
        const padding = flattenOrLong && PEM_QUANTUM_RE.test(paddedRun)
          && pemTailBoundaryOk(rest.slice(pad.length), tailSegment)
        if (padding) end += pad.length
        else assignmentLine = true
      } else {
        const contPad = flattenOrLong
          ? /^[ \t]+((?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{2}==)(?![A-Za-z0-9+/=]))/u.exec(rest)
          : undefined
        if (contPad && pemTailBoundaryOk(rest.slice(contPad[0].length), contPad[1])) {
          end += contPad[0].length
        } else if (assignment) {
          assignmentLine = true
        }
      }
      if (assignmentLine) {
        let prefix = run[0]
        for (;;) {
          const sep = prefix.search(/[ \t]+\S*$/u)
          if (sep <= 0) break
          prefix = prefix.slice(0, sep)
          if (matchPemBodyRun(prefix)) {
            lastGood = Math.max(lastGood, position + prefix.length)
            break
          }
        }
        break
      }
      const paddedTail = end !== run[0].length
      if (content.slice(end).trim() === '') {
        lastGood = lineEnd
        sawBody = true
        if (paddedTail) sawPadding = true
        if (!lineBreak) break
        position = nextLineStart
        continue
      }
      lastGood = position + end
      break
    }

    // 4. Before any body line only armor headers and a single blank line belong to the block.
    if (!sawBody) {
      if (PEM_ARMOR_HEADER_RE.test(content)) {
        lastGood = lineEnd
      } else if (content.trim() === '' && !blankUsed) {
        blankUsed = true
        lastGood = lineEnd
      } else {
        break
      }
      if (!lineBreak) break
      position = nextLineStart
      continue
    }

    // 5. After a body line only a PGP `=CRC` line may close the block.
    const checksum = PEM_CHECKSUM_RUN_RE.exec(content)
    if (checksum) {
      lastGood = content.slice(checksum[0].length).trim() === '' ? lineEnd : position + checksum[0].length
    }
    break
  }
  return lastGood
}

/**
 * Whole-block PEM scan run before the per-rule regex loop, so a private key larger than
 * the 32 KiB chunk window (or a multi-key bundle) is still replaced end to end. The END
 * shape is derived from the pack's own Private Key rule source.
 */
function redactPemBlocks(text, rule) {
  const beginRe = new RegExp(rule.regex.source, 'gu')
  const replacement = `[REDACTED:${rule.name}]`
  let output = ''
  let cursor = 0
  let match
  while ((match = beginRe.exec(text)) !== null) {
    if (match[0].length === 0) {
      beginRe.lastIndex++
      continue
    }
    if (match.index < cursor) continue
    const blockStart = match.index
    const afterBegin = blockStart + match[0].length
    // The END marker is located from right after BEGIN (it does not depend on line
    // structure), so a single-line PEM whose BEGIN, body and END share one line is still
    // closed. Only the unclosed fallback needs a line start, and only when the rest of the
    // BEGIN line is horizontal whitespace.
    const lineBreak = findLineBreak(text, afterBegin)
    // A JSON-escaped CRLF block leaves a two-character `\r` right after BEGIN; strip it the
    // same way the fallback does, otherwise the BEGIN line is mistaken for the one allowed
    // blank line and the real blank line ends the block (leaking the whole body).
    const tail = (lineBreak ? text.slice(afterBegin, lineBreak.index) : '').replace(/(?:\r|\\r)+$/u, '')
    const scanFrom = lineBreak && tail.trim() === '' ? lineBreak.index + lineBreak.length : afterBegin
    const end = findClosedPemEnd(text, afterBegin, match[0]) ?? findUnclosedPemEnd(text, scanFrom, afterBegin)
    output += text.slice(cursor, blockStart) + replacement
    cursor = Math.max(end, afterBegin)
    beginRe.lastIndex = cursor
  }
  return output + text.slice(cursor)
}

// Unquoted source-code expressions on JS/TS code lines that are never bare secret literals.
// A bare value is exempted only when BOTH hold:
//  1. the match head — line prefix + bare key + separator — is a JS/TS declaration,
//     typed field, parameter default or object-literal property, e.g. `const apiKey =`,
//     `private apiKey:`, `function f(apiKey =`, `return { apiKey:`, or an indented
//     `apiKey: expr,` property of a camelCase key (value lower-case, or a `Type<Arg>` generic); and
//  2. the value is a complete expression: a digit-free identifier, dotted member chain,
//     call whose `(` closes again on the same line, or `Type<Arg>` generic, all under 64
//     chars and pure `[A-Za-z_$.]`, on a line whose `(`/`)` count is balanced, with
//     nothing word-like trailing the value.
// Deliberate boundaries (kept redacted): quoted keys, keys that are not JS identifiers,
// snake_case keys and upper-case or non-identifier values in indented properties
// (`  api_key: <secret>,`; a `Type<Arg>` generic is the one upper-case exception), unclosed calls (`const apiKey = Foo(Bar`), stray `)`,
// `declare const x = …`, bash `export`/`declare -x`/`readonly VAR=…`, YAML/env
// assignments and log lines — including prose that merely starts with a JS keyword
// (`return error from auth api_key=…`, `public endpoint failed token=…`).
const CODE_KEY_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/u
// JS object keys are camelCase; a snake_case key is YAML/JSON/env shape.
const CODE_CAMEL_KEY_RE = /^[a-z][A-Za-z0-9]*$/u
// Every shape is digit-free on purpose: a digit-bearing token is a secret shape, so it
// stays redacted even on a code line.
const CODE_CALL_RE = /^[A-Za-z_$][A-Za-z_$]*(?:\.[A-Za-z_$][A-Za-z_$]*)*\((?:[A-Za-z_$][A-Za-z_$.]*)?$/u
const CODE_MEMBER_CHAIN_RE = /^[A-Za-z_$][A-Za-z_$]*(?:\.[A-Za-z_$][A-Za-z_$]*)+$/u
const CODE_GENERIC_TYPE_RE = /^[A-Za-z_$][A-Za-z_$]*(?:\.[A-Za-z_$][A-Za-z_$]*)*<[A-Za-z_$][A-Za-z_$.]*>$/u
const CODE_PURE_IDENT_RE = /^[A-Za-z_$][A-Za-z_$]*$/u
// Heads: the text between the line start and the matched key, keyed by the separator.
const CODE_HEAD_DECL_RE = /^\s*(?:export\s+)?(?:const|let|var)\s+$/u
const CODE_HEAD_PARAM_RE = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*(?:[A-Za-z_$][A-Za-z0-9_$]*)?\s*\([^;]*$/u
const CODE_HEAD_FIELD_RE = /^\s*(?:constructor\s*\(\s*)?(?:(?:public|private|protected|static|abstract|override|readonly|declare)[ \t]+)+$/u
const CODE_HEAD_OBJECT_RE = /^\s*(?:return|export\s+default)\s*\{[^};=]*$/u
const CODE_HEAD_INDENT_RE = /^[ \t]+$/u
// Nothing word-like may follow the value, and an indented property line must continue
// like an object literal (`,`/`;`/`)`/`//` right after the value) instead of ending in
// prose — `  api_key: value` without a delimiter stays redacted.
const CODE_STMT_TRAILING_RE = /^[ \t]*(?:$|[^\sA-Za-z0-9_$'"])/u
const CODE_PROP_TAIL_START_RE = /^[ \t]*(?:[,;)]|\/\/)/u
const CODE_PREFIX_MAX_SCAN = 1024
// Only the first non-space char within this many chars after the value is inspected.
const CODE_TAIL_SCAN = 64

function isCodeExpressionShape(value) {
  return value.length < 64
    && (CODE_CALL_RE.test(value) || CODE_MEMBER_CHAIN_RE.test(value)
      || CODE_GENERIC_TYPE_RE.test(value) || CODE_PURE_IDENT_RE.test(value))
}

/** JS/TS context of a match head, or `null` when the head is not code. */
function codeHeadKind(linePrefix, key, separator) {
  if (!CODE_KEY_RE.test(key)) return null
  if (separator.includes(':')) {
    if (CODE_HEAD_FIELD_RE.test(linePrefix)) return 'field'
    // `const apiKey: SomeType` — a declaration carrying a type annotation.
    if (CODE_HEAD_DECL_RE.test(linePrefix)) return 'declaration'
    if (CODE_HEAD_OBJECT_RE.test(linePrefix)) return 'property'
    if (CODE_HEAD_INDENT_RE.test(linePrefix) && CODE_CAMEL_KEY_RE.test(key)) return 'indent-property'
    return null
  }
  if (CODE_HEAD_DECL_RE.test(linePrefix)) return 'declaration'
  // A parameter default must still be inside the parameter list: `function f(x = a(b(c)), `.
  // Once that list's `(` closes again, later calls on the same line are not parameter defaults.
  const match = CODE_HEAD_PARAM_RE.exec(linePrefix)
  if (match) {
    const { depth, closed } = scanCodeParens(linePrefix, match[0].indexOf('('), true)
    if (!closed && depth > 0) return 'param-default'
  }
  return null
}

/**
 * Scan `(`/`)` outside string literals (with backslash escapes), `//` line comments and
 * `/* … *\/` block comments. `stopAtZero` halts once `)` closes back to depth 0 (parameter
 * list closed); negative depth always stops early so `)(` never counts as balanced.
 * Known boundary: a regex literal is not a lexer state here, so `(`/`)` inside `/…/` are
 * counted like code, and a `)` there can under-count depth. Any exemption that slips
 * through still has to pass the value-shape gate (only `[A-Za-z_$.]`, never `/` or `)`),
 * so it stays inside the documented digit-free identifier boundary.
 * Callers must pass a single line: an unterminated comment swallows the rest of `text`.
 * Note: on an early return the reported `depth` only marks "not balanced", not the net depth.
 */
function scanCodeParens(text, start = 0, stopAtZero = false) {
  let depth = 0
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (ch === '/' && text[i + 1] === '/') break
    if (ch === '/' && text[i + 1] === '*') {
      // An unterminated block comment swallows the rest of the line.
      const end = text.indexOf('*/', i + 2)
      if (end === -1) break
      i = end + 1
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      for (i++; i < text.length; i++) {
        if (text[i] === '\\') i++
        else if (text[i] === ch) break
      }
      continue
    }
    if (ch === '(') depth++
    else if (ch === ')') {
      depth--
      if (depth < 0 || (stopAtZero && depth === 0)) return { depth, closed: true }
    }
  }
  return { depth, closed: false }
}

/** `(`/`)` outside strings and comments must balance: an unclosed call or stray `)` is not code. */
function hasBalancedParens(line) {
  return scanCodeParens(line).depth === 0
}

function isCodeContextMatch(kind, value, { balanced, tail }) {
  if (!isCodeExpressionShape(value)) return false
  if (kind === 'indent-property') {
    // YAML keeps snake_case keys and upper-case/random values, so only a camelCase key
    // with a lower-case identifier value — or a `Type<Arg>` generic, which is unambiguously
    // a type — that continues like an object literal counts.
    if (!(/^[a-z]/u.test(value) || CODE_GENERIC_TYPE_RE.test(value)) || !CODE_PROP_TAIL_START_RE.test(tail)) return false
  } else if (!CODE_STMT_TRAILING_RE.test(tail)) {
    return false
  }
  return balanced
}

function isContextualSecretValue(value, rule, { quoted = false, codeContext = false } = {}) {
  if (value.length < rule.minLength) return false
  if (!/\d/u.test(value) && !(/[a-z]/u.test(value) && /[A-Z]/u.test(value))) return false
  const lower = value.toLowerCase()
  if (rule.ignoreValues.some(prefix => lower.startsWith(prefix.toLowerCase()))) return false
  // Only a variable reference (`${VAR}` / `$VAR`) is skipped — a dollar-prefixed hash such
  // as a bcrypt digest (`$2b$12$…`) is a real secret and must still be redacted.
  if (VARIABLE_REF_RE.test(value) || URL_RE.test(value)) return false
  if (UUID_RE.test(value) || PATH_PREFIX_RE.test(value) || PATH_SEGMENTS_RE.test(value)) return false
  if (!quoted && codeContext && isCodeExpressionShape(value)) {
    return false
  }
  return true
}

/** Keeps key name, quotes and separator; replaces only the value. */
function redactContextualSecretValues(text, rule) {
  const flags = rule.regex.flags.includes('g') ? rule.regex.flags : `${rule.regex.flags}g`
  const scan = new RegExp(rule.regex.source, flags)
  // Track the active line bounds monotonically so repeated matches on a very long
  // single line stay O(N) instead of rescanning back to the previous newline each time.
  let lineStart = 0
  let lineEnd = -1
  let lineBalanced = false
  let lineAllowed = false
  return text.replace(scan, (match, quote, key, separator, single, double, bare, offset, fullText) => {
    const value = single ?? double ?? bare
    const quoted = single !== undefined || double !== undefined
    if (typeof offset === 'number' && typeof fullText === 'string' && offset > lineEnd) {
      lineStart = Math.max(fullText.lastIndexOf('\n', offset - 1), fullText.lastIndexOf('\r', offset - 1)) + 1
      const nextNl = fullText.indexOf('\n', offset)
      const nextCr = fullText.indexOf('\r', offset)
      lineEnd = nextNl === -1
        ? (nextCr === -1 ? fullText.length : nextCr)
        : (nextCr === -1 ? nextNl : Math.min(nextNl, nextCr))
      const lineText = fullText.slice(lineStart, lineEnd)
      lineAllowed = hasInlineAllowMarker(lineText)
      lineBalanced = hasBalancedParens(lineText)
    }
    if (lineAllowed) return match
    let codeContext = false
    if (!quoted && quote === '' && typeof value === 'string' && typeof offset === 'number' && typeof fullText === 'string' && isCodeExpressionShape(value)) {
      if (offset - lineStart <= CODE_PREFIX_MAX_SCAN) {
        const kind = codeHeadKind(fullText.slice(lineStart, offset), key, separator)
        if (kind !== null) {
          const scanEnd = Math.min(lineEnd, offset + match.length + CODE_TAIL_SCAN)
          const rawTail = fullText.slice(offset + match.length, scanEnd)
          codeContext = isCodeContextMatch(kind, value, {
            balanced: lineBalanced,
            tail: rawTail.endsWith('\r') ? rawTail.slice(0, -1) : rawTail,
          })
        }
      }
    }
    if (typeof value !== 'string' || !isContextualSecretValue(value, rule, { quoted, codeContext })) return match
    const delimiter = single !== undefined ? "'" : double !== undefined ? '"' : ''
    return `${quote}${key}${quote}${separator}${delimiter}[REDACTED:${rule.name}]${delimiter}`
  })
}

function replacePatternChunked(text, regex, replacement) {
  if (text.length === 0) return text
  const flags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`
  const global = new RegExp(regex.source, flags)
  const matches = []
  let position = 0
  while (position < text.length) {
    const scanStart = Math.max(0, position - CHUNK_OVERLAP)
    let windowEnd = Math.min(text.length, position + CHUNK_SIZE + CHUNK_OVERLAP)
    let found = []
    for (;;) {
      const window = text.slice(scanStart, windowEnd)
      global.lastIndex = 0
      found = []
      let extend = false
      let match
      while ((match = global.exec(window)) !== null) {
        if (match[0].length === 0) {
          global.lastIndex++
          continue
        }
        const start = scanStart + match.index
        const end = start + match[0].length
        const lastEnd = matches.at(-1)?.end ?? 0
        if (start < Math.max(position, lastEnd)) {
          if (scanStart > 0 && start < position && start >= lastEnd) global.lastIndex = match.index + 1
          continue
        }
        if (end === windowEnd && windowEnd < text.length) {
          extend = true
          break
        }
        found.push({ start, end })
      }
      if (!extend) break
      windowEnd = Math.min(text.length, windowEnd + CHUNK_OVERLAP)
    }
    for (const match of found) {
      if (match.start >= (matches.at(-1)?.end ?? 0)) matches.push(match)
    }
    position += CHUNK_SIZE
  }
  if (matches.length === 0) return text
  let output = ''
  let last = 0
  for (const match of matches) {
    output += text.slice(last, match.start) + replacement
    last = match.end
  }
  return output + text.slice(last)
}

export function redactText(text, patterns) {
  if (typeof text !== 'string' || text.length === 0) return text
  // 1. Whole-block PEM scan first: identical for local and web packs and independent of
  //    the chunk window, because the Private Key rule is a fixed-prefix rule.
  const pemRule = patterns.find(pattern => pattern?.name === 'Private Key')
  let output = pemRule ? redactPemBlocks(text, pemRule) : text
  const names = patterns.map(pattern => pattern?.name).filter(name => typeof name === 'string')
  // 2. Protected ranges (`[REDACTED:...]`, gateway placeholders) pass through untouched.
  //    The text is re-split for every pattern round, so a `[REDACTED:<Rule>]` marker
  //    produced by an earlier rule is never re-eaten by a later one (a fixed-prefix hit
  //    keeps its own rule name instead of being downgraded to a contextual one), a
  //    lookbehind can never span a placeholder boundary, and a second pass is a no-op.
  for (const pattern of patterns) {
    let next = ''
    for (const segment of splitProtectedSegments(output, names)) {
      if (segment.protected) {
        next += segment.text
        continue
      }
      // A segment that starts right after a protected range is NOT a line start (protected
      // ranges never end with a newline), so guard its first character with a sentinel that
      // no rule can match at position 0 — `^`-anchored rules then behave as if the text had
      // never been split (`echo <token> KEY=value` keeps `KEY=value` intact).
      const guarded = segment.start > 0
      const chunk = guarded ? `\u0000${segment.text}` : segment.text
      const redacted = pattern.kind === 'contextual-secret'
        ? redactContextualSecretValues(chunk, pattern)
        : replacePatternChunked(chunk, pattern.regex, `[REDACTED:${pattern.name}]`)
      next += guarded && redacted.startsWith('\u0000') ? redacted.slice(1) : redacted
    }
    output = next
  }
  return output
}

export function sanitizeJson(value, patterns) {
  return sanitizeJsonValue(value, patterns, {
    active: new Set(),
    shells: new Map(),
    results: new Map(),
  })
}

function sanitizeJsonValue(value, patterns, state) {
  if (typeof value === 'string') {
    const text = redactText(value, patterns)
    return { value: text, changed: text !== value }
  }
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    return { value, changed: false }
  }
  const { active, shells, results } = state
  if (Array.isArray(value)) {
    if (active.has(value)) return { value: shells.get(value), changed: true }
    if (results.has(value)) return results.get(value)
    const shell = []
    shell.length = value.length
    shells.set(value, shell)
    active.add(value)
    try {
      let changed = false
      value.forEach((item, index) => {
        const result = sanitizeJsonValue(item, patterns, state)
        if (result.changed) changed = true
        shell[index] = result.value
      })
      const result = changed ? { value: shell, changed: true } : { value, changed: false }
      results.set(value, result)
      return result
    } finally {
      active.delete(value)
    }
  }
  if (isRecord(value)) {
    if (active.has(value)) return { value: shells.get(value), changed: true }
    if (results.has(value)) return results.get(value)
    const shell = {}
    shells.set(value, shell)
    active.add(value)
    try {
      let changed = false
      for (const [key, child] of Object.entries(value)) {
        const result = sanitizeJsonValue(child, patterns, state)
        if (result.changed) changed = true
        shell[key] = result.value
      }
      if (value instanceof Error || Object.prototype.toString.call(value) === '[object Error]') {
        for (const field of ['name', 'message']) {
          const current = value[field]
          if (typeof current !== 'string') continue
          const text = redactText(current, patterns)
          if (text !== current) changed = true
          shell[field] = text
        }
        // Unchanged stacks carry local file paths and must not leak into an Error envelope.
        const stack = value.stack
        if (typeof stack === 'string') {
          const text = redactText(stack, patterns)
          if (text !== stack) {
            changed = true
            shell.stack = text
          }
        }
      }
      const result = changed ? { value: shell, changed: true } : { value, changed: false }
      results.set(value, result)
      return result
    } finally {
      active.delete(value)
    }
  }
  return { value, changed: false }
}

export function sanitizeContent(content, patterns) {
  if (!Array.isArray(content)) return { content, changed: false }
  let changed = false
  const output = content.map(block => {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
      const text = redactText(block.text, patterns)
      if (text !== block.text) {
        changed = true
        return { ...block, text }
      }
    }
    return block
  })
  return { content: changed ? output : content, changed }
}

export function sanitizeErrorObject(error, patterns) {
  if (!isRecord(error)) return error
  const sanitized = sanitizeJson(error, patterns)
  return sanitized.changed ? sanitized.value : error
}
