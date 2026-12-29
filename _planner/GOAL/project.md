# Cue language, canonical project and atomic edits

Read this when building the parser, persistence, patch evaluator or queries. [time.md](time.md) owns occurrence clocks. [picture.md](picture.md) owns actual shaping and part survival. [tools.md](tools.md) adds bounded generation in Phase 2. One evaluator serves all of them.

## 1. Parse one small language

Keep tokens with start and end byte offsets, line and column. A newline ends a statement except inside a list, record, tuple or argument list. A block contains newline-separated statements. Strings are double quoted with JSON escapes. No executable string interpolation. Names match `[A-Za-z_][A-Za-z0-9_]*`. Preserve case. Decimal literals include `.3` and `-2f`. Never pass the input to a host language.

```text
statement   = binding | "change:" path "=" value | coupling | definition
binding     = name "=" value
coupling    = "couple(" eventRef ")" "{" driver* "}"
driver      = name "=" "drive(" arguments ")"
definition  = "add_tool" name "@" integer "(" parameters ")" "{" statement* "}"
path        = name selector*
selector    = "." name | "[" integer "]" | "[" integer ":" integer "]" | "[" string "]"
value       = scalar | path | call selector* | list | tuple | record | arithmetic | toolRef
call        = qualifiedName "(" arguments? ")"
arguments   = positional values in signature order followed by unique name=value pairs
record      = "{" (name ":" value separated by commas)? "}"
list        = "[" (value separated by commas)? "]"
tuple       = "(" value "," value ")"
toolRef     = name "@" integer
```

Definitions are enabled in Phase 2 with the restrictions in tools.md. Parse unary signs, grouped terms, `* /` then `+ -` with ordinary precedence. A property address remains a reference wherever a driver expects a target. A read in an expression is an input edge. Constructor bindings create permanent IDs. A scalar alias remains a named value node, so replacing one time expression retimes its consumers. Reject duplicate IDs, unknown arguments, assignments inside expressions, implicitly captured host variables and unresolved names. Resolve same-block references in two passes. Validate ownership and dependency cycles separately.

**Value types.** Keep integer and decimal literals exact through time arithmetic. Finite binary64 for geometry. Distinguish instants, durations, frame counts, samples, normalized UV, design px, angles in deg, 2/3-vectors with a basis, relative lengths in u with a scene ID, calibrated m, linear RGBA, coverage, paths, property addresses, typed node and artifact references. A scalar can multiply a vector. No implicit pixels-to-world conversion. `[0u,0u,1u]` is a point in the consuming basis. `#RRGGBB` and `#RRGGBBAA` are sRGB literals in strings. A typed time slot accepts `word("growth")` as its onset. Each constructor specifies its own defaults, required arguments and allowed outputs. Drive `capabilities` and errors from these same definitions.

## 2. Identity and storage

A project is a versioned, serializable snapshot of decisions. Use the following shape. Angle brackets describe typed data, never a required class hierarchy.

```text
Project = {schema:"cue/1", id, rev, format, font, assets, nodes, parts, tools,
           artifacts, bindings, overrides}
format  = {size:[W,H], fps:Rat, range:[Time,Time], audioHz:48000,
           primaries,transfer,seed,background}
Asset   = {id,digest,kind,locator,streams[],orientation,color,metadata}
Stream  = {index,kind,timeBase:Rat,startPTS,endPTS,codec,extent,displayIndex?}
Node    = {kind,op,parent:ID|null,order:int,p:Map<Field,Value>,origin}
Part    = {owner,kind,logicalIDs[],fontGlyph?,ordinal,p}
Origin  = {author:"agent"} | {author:"tool",instance,version,localID,slot?}
Request = Node(kind=request, p={source,stream,range,seed?,options,requires[]})
Artifact= {kind,digest,source,stream,domain,basis,grid,refPTS,method,
           dependencies[],chunks[],valid[],uncertainty,status,reasons[]}
Rat     = [signed numerator,positive denominator] reduced, canonical zero [0,1]
Address = [ownerID,partID|null,field,...componentOrKeyPath]
```

Serialize keyed maps in stable UTF-8 order, ordered slots as arrays. Use JSON integers within the exact safe range and canonical decimal strings for larger integer limbs. Use integer arithmetic internally for rationals. Store quantities as `{"q":[7,1],"unit":"f"}`, direct refs as `{"ref":"talk"}`, property expressions as `{"read":["head",null,"scale"]}` and operators as `{"op":"add","args":[…]}`. Persist speech anchors as `{"anchor":[occurrence,segment,artifact,token,phase]}` with the query retained on the binding. Preserve author source spans in the revision receipt. Derived geometry, frame buffers and caches stay out of the snapshot.

| Node kind | Payload and ownership |
|---|---|
| object | Public constructor arguments expanded to named fields. Live defaults such as parent end remain links. `parent` alone owns spatial containment. `order` is the paint ordinal from creation. |
| value | `value` expression, optional original query. Inline anchors receive stable internal IDs beneath the consuming input. |
| collection | `slots:[{key,ref}],shared`. Membership never transfers spatial ownership. |
| event | `at,peak,release`. Event start is derived. |
| channel | `target,at,keys:[{id,dt,value}],offset,stagger,ease,mode`. Keys have stable IDs. |
| relation | Typed input ports, target and settings of an effect, transition, attachment, distribution or relationship. |
| request | Source evidence request. `bindings[requestID]` selects one immutable digest. Unresolved requests have no binding. |
| instance | Pinned definition key, typed arguments and generated output IDs. `tools[versionID]` holds its immutable typed body, signature, digest and budget. |

A human name is stable within its scope. Generated IDs join segments with `/`. A source occurrence has a unique ID even when another occurrence samples identical bytes. Parts reference the shaping owner. Arrays such as `head.char[2]` and `pop.keys[1]` resolve once to IDs for stored reads and patches. Never retarget a drive because the third letter changed. Slice ends are exclusive. Indexing is zero-based. Quoted slot selection and dot selection identify the same named slot.

**A real lowering.** For this block, `pop` is a normal channel after lowering. No second motion engine is attached to events.

```cue
beat = event(12f, peak=6f, release=15f)
head = compose.text("Timing", width=650px)
couple(beat) {
  pop = drive(head.scale, [(0f,.8),(on_peak,1.2),(on_release,1)])
}
```

```json
{
  "kind":"channel","op":"motion","parent":null,"order":2,"origin":{"author":"agent"},
  "p":{"target":{"read":["head",null,"scale"]},"at":{"read":["beat",null,"start"]},
       "keys":[{"id":"k0","dt":{"q":[0,1],"unit":"f"},"value":0.8},
               {"id":"k1","dt":{"read":["beat",null,"peak"]},"value":1.2},
               {"id":"k2","dt":{"read":["beat",null,"release"]},"value":1}],
       "offset":{"q":[0,1],"unit":"f"},"stagger":{"q":[0,1],"unit":"f"},
       "mode":"replace","ease":"smooth"}
}
```

At 30 fps the peak is frame 18. After the following patch it is frame 20 at 1.15. The release stays at frame 27.

```cue
change: beat.peak = 8f
change: pop.keys[1].value = 1.15
```

```json
{"set":[
  {"address":["beat",null,"peak"],"value":{"q":[8,1],"unit":"f"}},
  {"address":["pop",null,"keys","k1","value"],"value":1.15}
]}
```

The enclosing `apply.base` controls the transaction. The canonical patch above is the equivalent `apply.patch`. It cannot bypass validation.

## 3. The transaction

1. Pin base. Resolve existing selectors against that snapshot. Resolve new declarations in a private candidate. Collect `set`, `unset`, `remove` and new nodes. Disallow conflicting writes, including vector plus component and overlapping slices. `change: beat = event(...)` with an existing constructor is invalid. Edit `beat.at` or other fields. A value alias can replace its expression.
2. Lower constructor fields, defaults and symbolic time expressions. Resolve speech against available evidence. Reshape affected text and reconcile part IDs. Reconcile changed slots by key. Preserve stable addresses. Return orphaned references with their source locations. Permit the same transaction to explicitly remove or redirect them, using stable addresses for newly created parts through an explicit selection on a newly bound text object.
3. Reject dangling references, invalid windows, nonmonotonic driver keys, incompatible bases and multiple replacement writers. Build dependency edges at property granularity, including timing, alias, parent and read dependencies. Topologically sort, report a concrete cycle with ports. Distinguish an absent prerequisite from an invalid expression. A pending query receives a typed placeholder status and no counterfeit numeric value.
4. Store authored setters in `nodes[id].p` or `parts[id].p`. Direct edits of generated values live in `overrides` keyed by canonical JSON address. Argument edits update the linked parameter once. `inherit()` clears the override. `remove()` deletes an explicit node only when no surviving live edge needs it. Removal of an instance owns the generated closure, never its input objects.
5. Recheck HEAD under the project writer lock. Write immutable blobs and a candidate snapshot under temporary names, flush, then atomically publish the new HEAD on the same volume. Release the lock. Interrupted writes leave the prior HEAD readable. Concurrent writers against one base produce at most one successor. A no-op returns the existing revision. Save canonical patch, predecessor and receipt. `restore` uses the same publication protocol.
6. Invalidate downstream evaluations over the union of old and new support. Include changed key neighbors, projected bounds, temporal filter support, shutter and audio tails. A different fill keeps shape and measurements. A text edit may change a mask, attached point and transition. A crop changes view mapping and sampling demand. A trim may require more source chunks. None of these operations changes source evidence already bound to identical input.

Evaluate derived fields lazily at the exact instant and memoize by revision, typed address, time and evaluation stage. A drive reads base layout only when explicitly requested. Evaluated geometry cannot feed itself. Mark every read with its dependencies so `explain` traverses the real calculation. For a base overwritten by a driver return both numbers and the path that actually controls the displayed value.

## 4. Decisions that must survive disk

Publish a compact snapshot index and content-addressed evidence under the selected project directory. Store blobs once. Preserve the original frame index and speech response even when replacing a model version. The bytes of the input determine asset identity. File stamps may accelerate change detection. On reopen verify identities before reusing evidence or exporting. A changed file at the same path gets `asset_changed`, never silent rebinding. Reject unknown major schemas with the required version.

The minimum decisive exercise is a single atomic operation that changes copy, timing and a subpart override while another request holds a render snapshot. The old render stays intact. Introduce one invalid key into the block and show no part of it becomes visible. Then reopen in a new process and explain exactly which driver and token produced the revised frame.
