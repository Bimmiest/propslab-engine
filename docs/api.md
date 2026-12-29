---
type: reference
---

# Using the engine as a library

The engine is logic with no UI. It runs with no change in a browser, in a Web
Worker and under Node. Its one runtime dependency is the PCRE2 WebAssembly
module, which runs each pattern that a user writes. Load that module one time,
before the first run ([the regex engine](#the-regex-engine)). `runPipeline` is
the entry point:

```text
runPipeline(rawData, metadata, propsConfInput, transformsConfInput, options?)
```

`options` is `PipelineOptions`:

| Option | Default | What it does |
|---|---|---|
| `perEventPipeline` | — | Matches the stanzas for each event, and not one time for all the events. Thus a metadata rewrite in a transform changes the stanzas of the search-time stages. |
| `captureOffsets` | `true` | Records the position of each capture of an `EXTRACT` in `fieldOffsets`. |
| `now` | `Date.now()` | The current time, in epoch milliseconds. It is the clock for each thing that Splunk measures against the clock: the bounds `MAX_DAYS_AGO` and `MAX_DAYS_HENCE`, the year of a `TIME_FORMAT` that has no year, the `_time` of an event with no timestamp, and eval's `now()` and `time()`. |
| `limits` | `DEFAULT_LIMITS` | Bounds on the work of a run (`RunLimits` in `runContext.ts`). Give any of them. See [the limits of a run](#the-limits-of-a-run). |
| `onStage` | — | `(stage, events) => void`. The engine calls it when each stage starts, with the name of the stage (one of `RUN_STAGES` in `runStages.ts`) and the number of events. The MCP server uses it to say where a stopped run was. It must not throw. |

**Give `now` when you replay recorded data.** A recorded sample has absolute
timestamps. After some years, `MAX_DAYS_AGO` (2000 days by default) refuses
them, and the output changes only because of the date. Set `now` to the time
of the recording, and the result stays the same.

### The limits of a run

| Limit | Default | When the run gets to it |
|---|---|---|
| `maxRawChars` | 1,000,000 | The engine cuts the input at the last complete line before the limit. A warning says so. |
| `maxEvents` | 25,000 | Line breaking stops, and the engine drops the rest of the input. A warning says so. |
| `maxClones` | 50,000 | `CLONE_SOURCETYPE` makes no more copies. The events that it already made stay, and a warning says so. |
| `explanationsPerDirective` | 50 | The engine stops the analysis of the events that a directive did not match ([no-ops](#the-cost-of-a-no-op)). |
| `maxRunMs` | no limit | The stages stop at the next regex call, and an error names the stage. |

## Diagnostics

`runPipeline` returns a list of `ValidationDiagnostic` in `diagnostics`.
`parseConf` returns its diagnostics in `errors`. A diagnostic has these
fields:

| Field | What it holds |
|---|---|
| `code` | What the diagnostic is about: one `DiagnosticCode`, from the tables below. `DIAGNOSTIC_CODES` lists them all, for a caller that needs them at run time. |
| `level` | `error`, `warning` or `info`. |
| `message` | The text for a person. The words can change in any release. |
| `file` | `props.conf` or `transforms.conf`, or `raw` for a problem in the input data. |
| `layer`, `line`, `column` | Where the problem is. When `file` is `raw`, `line` is a line of the input. |
| `directiveKey` | The key of the directive, when the diagnostic is about one directive. |
| `suggestion` | A replacement to show to the user, when the engine has one. |
| `reason` | Why it failed, from the part that failed: PCRE2 for `regex-invalid`, the parser or the evaluator for `eval-error`, the stage for `processor-failed`, and the parser of the first event for `json-invalid` and `extraction-failed`. |
| `count` | How many events, for `json-invalid`, `extraction-failed`, and `processor-failed` when some events failed. How many characters went, for `raw-text-dropped`. |
| `value` | The value that the diagnostic is about: the mode of `KV_MODE` or `INDEXED_EXTRACTIONS` for `json-invalid` and `extraction-failed`, the `DEST_KEY` for `setting-inert-in-phase` from `REPORT-`, and the epoch for `epoch-out-of-range`. |
| `field` | The field, for `eval-error`, `field-alias-single-quotes` and `field-name-needs-quotes`. |
| `stage` | The `RunStage` that failed, for `processor-failed`. |
| `stanza` | The `transforms.conf` stanza, for each diagnostic of the transforms stage. |
| `attributes` | The search-time attributes, for `setting-inert-in-phase` from `TRANSFORMS-`. |

**Act on the code and the data fields, not on the message** (#4, #11).
The codes are part of the public API. To rename or remove a code is a
breaking change. One code can come from more than one stage, and at more
than one level. For example, `regex-invalid` is an error for `TIME_PREFIX`
and a warning for `EXTRACT`. `directiveKey` names the directive.

The conf text:

| Code | What it means |
|---|---|
| `malformed-line` | A line is not a comment, a stanza header, a directive or a continuation. |
| `directive-miscased` | The case of a key is wrong (`kv_mode`). Splunk ignores the line. |
| `directive-misspelled` | A key is one edit from an attribute (`TIME_FROMAT`). Splunk ignores the line. |
| `directive-in-wrong-file` | The attribute belongs to the other conf file. Splunk ignores it in this file. |
| `directive-unclassified` | A valid Splunk attribute that the engine does not document or simulate. |
| `directive-not-simulated` | The engine knows the directive, but does not simulate it. The preview ignores it. |
| `stanza-pattern-invalid` | The pattern of a `[source::…]` or `[host::…]` stanza does not compile. The stanza never matches. |
| `transform-not-found` | `TRANSFORMS-`, `RULESET-` or `REPORT-` names a stanza that `transforms.conf` does not have. |
| `transform-unreferenced` | No directive in `props.conf` names this `transforms.conf` stanza. |
| `setting-inert-in-phase` | A transforms setting does nothing in the phase of its stanza, for example `DEST_KEY` in a `REPORT-` stanza. |
| `repeat-match-ignored` | `REPEAT_MATCH` with `DEST_KEY = _raw`. Splunk ignores `REPEAT_MATCH`. |
| `value-not-boolean` | The value is not a boolean that Splunk knows. Splunk reads it as false. |
| `value-not-integer` | The value is not an integer. |
| `value-negative` | The value is negative, and the directive does not accept a negative value. |
| `value-not-in-enum` | The value is not one of the values that the directive accepts. |
| `route-age-invalid` | The value of `ROUTE_EVENTS_OLDER_THAN` is not an age. No event goes to a different index because of its age. |
| `tz-alias-invalid` | An entry of `TZ_ALIAS` is not `<abbreviation>=<timezone>`. The engine skips the entry. |
| `regex-limit-capped` | `MATCH_LIMIT` or `DEPTH_LIMIT` is 0 or more than 10,000,000. The preview uses 10,000,000. |
| `dest-key-unknown` | Splunk does not document this `DEST_KEY`. It has no routing effect. |
| `dest-key-not-simulated` | `DEST_KEY` is a valid routing key that the engine does not simulate, for example `_TCP_ROUTING`. |
| `format-prefix-missing` | The `FORMAT` of a `DEST_KEY = MetaData:…` transform has no `host::`, `source::` or `sourcetype::` prefix. |
| `format-has-index-prefix` | The `FORMAT` of a `DEST_KEY = MetaData:Index` transform starts with `index::`. Splunk keeps the prefix. |
| `json-extracted-twice` | `INDEXED_EXTRACTIONS = json`, and search time extracts the JSON again. Splunk gives each field two values. |
| `xml-pipeline-missing` | An XML value of `INDEXED_EXTRACTIONS`, with no valid `XML_INDEXED_EXTRACTIONS_PIPELINE`. Nothing is extracted. |
| `line-breaker-no-capture-group` | `LINE_BREAKER` has no capture group. Splunk breaks on newlines. |
| `field-alias-wildcard` | A `FIELDALIAS` has a wildcard. Splunk does not apply it. |
| `field-alias-single-quotes` | A name in a `FIELDALIAS` has single quotes. Splunk reads them as part of the name. |
| `field-name-needs-quotes` | A field name in an `EVAL-` expression has characters that need single quotes. |
| `leading-underscore-stripped` | A directive names a field with leading underscores, and index time removed them from the name. |
| `sed-not-an-expression` | The value of a `SEDCMD` is not a sed expression. |
| `sed-delimiter-missing` | A `SEDCMD` expression has no closing delimiter. |
| `sed-sets-unequal-length` | The two sets of a `SEDCMD` `y///` do not have the same length. |
| `sed-flag-not-simulated` | A `SEDCMD` has the numeric occurrence flag (`s/…/…/N`), which the engine does not simulate. |
| `sed-text-ignored` | A `SEDCMD` has text after a command that is not a flag and not another command. |
| `transform-no-write-meta` | An index-time transform extracts fields, with no `WRITE_META = true` and no `DEST_KEY`. Splunk keeps none of them. |
| `report-no-format` | A `REPORT-` stanza matched, with no `FORMAT` and no named groups. It extracts nothing. |

Patterns and expressions:

| Code | What it means |
|---|---|
| `regex-invalid` | A pattern does not compile. The message gives the reason from PCRE2. |
| `regex-limit-reached` | A search for each match stopped at a regex limit. The result holds only the matches before the limit. For `TIME_FORMAT`, the engine did not read the timestamp. |
| `eval-error` | An `EVAL-`, `INGEST_EVAL` or `STOP_PROCESSING_IF` expression did not parse, or did not evaluate. |
| `eval-function-not-simulated` | The engine does not fully simulate an eval function. The result can be different from Splunk. |

The events:

| Code | What it means |
|---|---|
| `json-invalid` | Some events are not valid JSON (`INDEXED_EXTRACTIONS = json` or `KV_MODE`). `line` is the first of them. |
| `extraction-failed` | `KV_MODE` or an XML `INDEXED_EXTRACTIONS` failed on some events. `line` is the first of them. |
| `kv-maxchars-reached` | Automatic key-value extraction reads only the first 10240 characters of an event, and an event is longer. |
| `timezone-unresolved` | The engine cannot find the offset of a timezone. It uses UTC. |
| `timestamp-out-of-bounds` | A timestamp is outside a bound, for example `MAX_DAYS_AGO`. The engine does not use it. |
| `epoch-out-of-range` | `DEST_KEY = _time` or `INGEST_EVAL _time` gave a value that is not a date. The event keeps its `_time`. |
| `meta-fields-dropped` | `DEST_KEY = _meta` replaced `_meta`, and removed the indexed fields that were in it. |
| `raw-text-dropped` | `DEST_KEY = _raw` replaced the event, and removed most of its text. |
| `clone-loop` | `CLONE_SOURCETYPE` clones to a sourcetype that is already in the chain. The engine stops there. |
| `clone-limit-reached` | `CLONE_SOURCETYPE` made `maxClones` copies in the run. The engine makes no more. |
| `sourcetype-assigned` | A `[source::…]` or `[host::…]` stanza assigned the sourcetype at input. |
| `sourcetype-renamed` | `rename` changed the sourcetype that search time reads. |
| `clones-not-rematched` | In batch mode, search time does not match the stanzas again for the clones. Set `perEventPipeline`. |
| `rewrites-not-rematched` | In batch mode, search time does not match the stanzas again after a metadata rewrite. Set `perEventPipeline`. |

The run:

| Code | What it means |
|---|---|
| `input-truncated` | The input is longer than `maxRawChars`. The engine cut it at the last complete line. |
| `event-limit-reached` | Line breaking stopped at `maxEvents`. The engine did not process the rest of the input. |
| `time-budget-reached` | The run used all of `maxRunMs`. The events go through the stage and the stages after it with no change. |
| `processor-failed` | A stage threw an error. The events go through it with no change. |

## Conf layers (`default/` and `local/`)

> **Only the API.** The editors of propslab's app hold one props.conf and one
> transforms.conf, with no layers. Thus the app cannot use this section yet.
> [propslab#132](https://github.com/Bimmiest/propslab/issues/132) and
> [propslab#86](https://github.com/Bimmiest/propslab/issues/86) track this.

`parseConf`, and thus `runPipeline`, accept the text of one conf, or a list of
layers. Put the layer with the lowest precedence first. A caller that reads an
app from disk gives `$APP/default/props.conf` and then
`$APP/local/props.conf`:

```ts
import { runPipeline } from 'propslab-engine';

runPipeline(
  raw,
  metadata,
  [
    { layer: 'default', text: defaultProps },
    { layer: 'local', text: localProps },
  ],
  [
    { layer: 'default', text: defaultTransforms },
    { layer: 'local', text: localTransforms },
  ],
);
```

`layer` is a label of your choice, for example `app/local` or `system/local`.
The engine keeps it as provenance. The order of the list sets the precedence,
because only the caller knows how its layers rank.

The merge is for each attribute in a stanza, not for each file. A `local`
stanza replaces only the attributes that it names. The other attributes of the
`default` stanza stay. This is the result of a simple rule: in a stanza, the
last value of a key wins.

Layered input adds provenance to the result:

- Each `ConfDirective` has the `layer` that it came from. This is also true for
  the directives that `mergeDirectives` returns. Thus you can find the file
  that set each attribute.
- The value that wins a key has `overrides`, nearest first. `overrides[0]` is
  the value that applies if you delete the line that won. Each value that lost
  has `overriddenBy`.
- Each `ConfStanza` has `layers`: each file that defines it, lowest first. Its
  `layer` and `lineRange` name the file with the highest precedence.
- Each diagnostic for a directive or a stanza has `layer` and `line`, because
  two files can each have a line 7.

A string gives the same result as before, with no provenance. One layer gives
no merge. Layered input and stanza precedence
([pipeline.md](pipeline.md#stanza-precedence)) are the two halves of what
`btool … --debug` shows: the stanza that won, and the file that set each
value.

The merge is in one stanza only. A directive that wins in its stanza can lose
to a stanza with a higher precedence. `matchStanzas` and `mergeDirectives`
decide that.

## The regex engine

Each pattern that a user writes runs on **PCRE2, compiled to WebAssembly**,
through `src/utils/splunkRegex.ts`. These are the patterns:

- `LINE_BREAKER`, `BREAK_ONLY_BEFORE`, `MUST_BREAK_AFTER` and `TIME_PREFIX`
- `EXTRACT`, the `REGEX` of a transform, and `SEDCMD`
- `FIELD_HEADER_REGEX` and the other patterns of `INDEXED_EXTRACTIONS`
- eval's `match()`, `replace()`, `like()` and `mvfind()`
- the stanza patterns `[source::…]` and `[host::…]`, which Splunk reads as
  PCRE.

Splunk's regexes are PCRE. Thus the engine runs the same regex engine as
Splunk, and not a translation into JavaScript. Each consumer compiles through
this one module, so two consumers cannot disagree about what a pattern means.
The engine's own patterns (strftime formats, date recognition) stay JavaScript
regexes.

The module is [`pcre2-wasm-utf16`](https://github.com/Bimmiest/pcre2-wasm-utf16),
pinned to a commit. It is PCRE2 10.48, the 16-bit library in UTF mode, built
from the pinned release by its `build/build.sh`, with clang and `wasm-ld`. Its
offsets are UTF-16 code units, which are the indexes of a JavaScript string.
Its README gives its API and its build.

### Initialising it

The engine API is synchronous, but a WebAssembly module must be compiled
before its first use. Do it one time, before the first pattern compiles:

```ts
import { initRegexEngine, initRegexEngineSync } from 'propslab-engine';

// Node, or a worker: synchronous is fine.
initRegexEngineSync(readFileSync(createRequire(import.meta.url).resolve('pcre2-wasm-utf16/pcre2.wasm')));

// A browser's main thread: asynchronous.
await initRegexEngine(WebAssembly.compileStreaming(fetch(wasmUrl)));
```

A pattern that compiles before this throws an error. `runPipeline` stays
synchronous.

How propslab loads the module:

- **The page** loads it before its first render.
- **Each Web Worker** loads its own copy from the same fixed URL on the same
  origin, before it says that it is ready ([propslab's
  architecture.md](https://github.com/Bimmiest/propslab/blob/main/docs/architecture.md#workers)).
  A worker never takes the module from a message. Otherwise the data of a
  message can choose the code that the worker compiles.
- **The MCP server** compiles it one time for each process, and gives it to
  each worker that it starts. The compile is not part of the time budget of a
  request.

Measured with no cache: the compile takes 2–7 ms in Chromium with no head, and
about 1 ms in Node. V8 compiles WebAssembly lazily, with its baseline
compiler. When the optimising compiler compiles the whole module first
(`--no-liftoff --no-wasm-lazy-compilation`), it takes 380–470 ms in Chromium
and about 200 ms in Node. In propslab's end-to-end suite, the fetch, the
compile and the instantiation of the page took 76 ms together, against a
budget of 2 s.

A browser needs `'wasm-unsafe-eval'` in the `script-src` of the
Content-Security-Policy. It lets the page compile WebAssembly, and nothing
more.

### Semantics

The engine does what PCRE does, not what a JavaScript regex does:

- `$` also matches before a final newline. `\z` is the end. `\Z` is the end, or
  the position before a final newline. `\A` is the start, also with `(?m)`.
- The newline is LF. Thus `.` matches `\r`.
- Possessive quantifiers, atomic groups, recursion, conditionals, `\K`, `\G`,
  `\Q…\E`, POSIX classes, `\h`, `\v`, `\R`, Unicode properties (`\p{…}`), and
  inline options at any position, for the group that holds them.
- The engine compiles patterns in UTF mode, with no UCP. Thus `.` is one
  character, also an astral character. `\w`, `\d`, `\b` and the POSIX classes
  are ASCII, as in Splunk. `(*UCP)` selects the Unicode classes. A lone
  surrogate in a subject matches as U+FFFD.
- A global search (`REPEAT_MATCH`, search-time `REPORT`, `SEDCMD …/g`, eval
  `replace()`) follows the rule of PCRE2. After an empty match, the next try
  starts at the same position, and it cannot be empty, as in Perl. JavaScript
  moves forward by one code unit instead.
- A capture group in a repeated group keeps the value of the last repeat that
  set it.

The syntax of a replacement is not PCRE2's. Splunk does not use
`pcre2_substitute`. Thus each directive expands its own template from the
groups of the match:

- `SEDCMD`: sed's `\1` and `&`
- the `FORMAT` of a transform: `$1` and `$0`
- eval `replace()`: `\1`.

### MATCH_LIMIT and DEPTH_LIMIT

`EXTRACT` runs with the `MATCH_LIMIT` and `DEPTH_LIMIT` of its props.conf
stanza. `REPORT` and `TRANSFORMS` run with the limits of their transform
stanza. If a stanza does not set them, they are Splunk's defaults, 100000 and
1000, and 0 means no limit.

- A match that gets to a limit is no match, as in Splunk. A diagnostic names
  the limit.
- A search for each match (a global `SEDCMD`, eval `replace()`, a search-time
  extraction, or `REPEAT_MATCH`) can get to a limit after some matches. It
  keeps the matches before the limit, and a warning names the directive and
  says that the result is not complete.
- The patterns outside field extraction run with the defaults of PCRE2: ten
  million each. The memory for backtracking is 64 MiB or less for each match.

Two cautions. Each comes from PCRE2, because the limits got their names in
PCRE1:

- **The count is the count of the interpreter.** WebAssembly has no JIT, so
  each match runs the interpreter of `pcre2_match`. The JIT of PCRE2 counts
  the same limit in a different way. The engine models the interpreter.
- **`DEPTH_LIMIT` is approximate.** PCRE1's `match_limit_recursion` counted
  recursion on the C stack. PCRE2 counts frames of backtracking on the heap.
  Thus the same `DEPTH_LIMIT` stops a pattern at a different depth.

### Known differences from Splunk's PCRE

Splunk documents its regexes as PCRE. Where PCRE2 and PCRE1 are different, the
engine does what PCRE2 10.48 does. It does not copy PCRE1:

- `\K` in a lookaround is a compile error in PCRE2 10.38 and later. PCRE1
  accepted it.
- PCRE2 accepts a lookbehind of variable length, when each branch has a bound
  of 255 characters or less. PCRE1 needed each branch to have a fixed length.
  A pattern that uses this compiles here, and possibly not in Splunk.
- The error messages are the words of PCRE2.
- The limits count in a different way, as above.

Use the syntax that PCRE1 and PCRE2 share. Compare a pattern that needs newer
syntax with a real indexer.

### The bounds of a run

The limits of PCRE2 bound each match, but not a run. Many events with many
patterns can take seconds, while each match stays in its limits. Set
`limits.maxRunMs` to bound a run. After that time, the stages stop at the next
regex call, and an error names the stage
([propslab ADR 0019](https://github.com/Bimmiest/propslab/blob/main/docs/adr/0019-a-run-stops-at-its-time-budget.md)).
A `MATCH_LIMIT` or `DEPTH_LIMIT` of 0, or of more than 10,000,000, becomes
10,000,000. Thus one match takes approximately 0.2 s or less.

**A consumer that runs patterns that it did not write must use a thread that
it can stop.** A run can go past its budget by one match, and by work that
uses no regex. propslab does this:

- The app sets `maxRunMs` to 4 s. It runs the pipeline, the Regex and
  Timestamp tabs and the `TIME_FORMAT` hover in workers, each with a watchdog.
- The MCP server stops its worker at the `timeout_ms` of the call.

The ReDoS heuristic (`src/utils/redosHeuristic.ts`) does not refuse a pattern,
because Splunk does not refuse a valid pattern. The MCP server uses it only to
put the patterns of its timeout report in order.

The cost of PCRE2, measured in Node on 20,000 synthetic key-value events (two
`EXTRACT`s, a `REPORT` with `MV_ADD`, a `SEDCMD` and a `TIME_PREFIX`):

- The pipeline took 2.3 s on PCRE2, and 1.7 s on V8's irregexp.
- The two examples of propslab, made as large as the 1 MB limit, took 0–25%
  more time.
- A typical `EXTRACT` takes approximately 1.8 µs for each event, and 1.4 µs
  on irregexp.
- In the browser, propslab's paste of 20,000 events (`e2e/perf.spec.ts`) ran
  its pipeline in approximately 2.7 s, and in 2.5 s before, on the same
  machine.

### The cost of a no-op

The engine explains a directive that did nothing (`event.noOps`), and this
work has a bound for each run too. For a pattern that did not match, the
engine finds how far the pattern got. This costs approximately log(atoms)
more regex runs. The engine does it for the first 50 events that each
directive does not match in a run. After that, a miss of the directive has
`{ kind: 'not-explained' }`, not `{ kind: 'no-match', … }`. `describeNoOp`
shows it as "Not analysed: explanation limit reached for this directive". A
caller that groups no-ops counts these events apart from the events with an
explanation, as `groupNoOps` does.

The table of formats for automatic timestamp recognition
(`timestampRecognizer.ts`) stays on JavaScript regexes. The engine makes these
patterns from strftime formats, a user does not write them, and they run on
each line.

## Schema coverage

The engine checks the names of the extracted fields against two schemas. Each
function takes the field names, and gives one result for each model or class.

| Function | Schema | Data |
|---|---|---|
| `validateCimCompliance` | The Splunk CIM | `CIM_MODELS`, `CIM_VERSION` |
| `validateOcsfCoverage` | OCSF | `OCSF_CLASSES`, `OCSF_OBJECTS`, `OCSF_VERSION` |

**An OCSF attribute is present** when a field name is its path, or starts
with its path and a `.`. The engine first removes each `{}`, the array marker
of the JSON extraction. Thus `src_endpoint.ip` makes `src_endpoint` present,
and `src_endpoint_ip` does not. The comparison is case-sensitive.
`ocsfPresentPaths` gives the paths that a set of field names makes present.

**The OCSF check has limits:**

- It checks presence only. It does not check the type or the value of an
  attribute. An `activity_id` of `99` is present.
- It does not include profiles or extensions. A class has only the attributes
  that it and its parents declare.
- It goes one level into an object. The attributes of `src_endpoint` have a
  result, and the attributes of `src_endpoint.location` do not.
- It does not include deprecated classes or attributes.

A result gives the attributes in order of requirement, the present and
missing lists for the required and recommended attributes, two shares, and
the state of each constraint (`at_least_one` or `just_one`). Each class has
the attributes of `OCSF_BASE_EVENT`. A consumer that ranks classes can leave
those out, because they do not make one class different from another.

## Running the engine under Node

`captureOffsets: false` does not record the positions of the captures. Use it
if you do not show highlights. It does not change the regex engine of a
pattern.

The V8 flags `--enable-experimental-regexp-engine-on-excessive-backtracks
--regexp-backtracks-before-fallback=1000` protect only the engine's own
JavaScript regexes, which have fixed shapes. User patterns do not run on V8's
regex engine.

[propslab's `packages/mcp-server`](https://github.com/Bimmiest/propslab/blob/main/packages/mcp-server)
is a Node consumer of this kind. Each engine run is in a `worker_threads`
worker, with a time budget and a hard stop. The server compiles the regex
engine one time, and gives it to each worker.
