# Navigate code

At “navigate”, CODE stretches up behind the presenter's hair. A lime `</>` turns above the right index finger. “Rough idea into a finished project” builds IDEA → APP. The [direction](direct.json) contains all ten creative decisions. The [revision](revise.json) delays the accent until the end of “navigate” and moves it 36 px left and 56 px up.

Run from the repository root in PowerShell 7 with the [local dependencies](../../README.md#install-in-a-new-checkout) and supplied desk source. Choose an unused directory. Each call starts a new CLI process.

```powershell
$project = "_test/runs/gesture/edit"
function Invoke-CueRequest([string]$Json) {
  $r = $Json | node --import tsx src/cli.ts --project $project --request - | ConvertFrom-Json -Depth 100
  if ($LASTEXITCODE -ne 0 -or !$r) { throw ($r.diagnostics | ConvertTo-Json -Depth 20) }
  $r
}
(Invoke-CueRequest (Get-Content examples/gesture/create.json -Raw)).rev
(Invoke-CueRequest (Get-Content examples/gesture/take.json -Raw)).rev
```

Only run the next request with permission to send the mapped 15–25 s of speech to Groq. Provide `GROQ_API_KEY` to that process only. Keep it out of JSON. Check the returned words before applying the edit.

```powershell
(Invoke-CueRequest '{"op":"prepare","base":1,"targets":["speech:talk"],"range":["0s","10s"],"language":"en","allowRemote":["speech"]}').result.tasks
(Invoke-CueRequest '{"op":"measure","rev":2,"id":"talk","what":"words"}').result.words
```

The [observations](observations.json) name the finger and the person. On this take the matte loses identity at project frame 130. Check the valid intervals in the replies. The first painted title frame is 132. A different transcript or support gap can require changing the direction.

```powershell
(Invoke-CueRequest (Get-Content examples/gesture/observations.json -Raw)).rev
(Invoke-CueRequest '{"op":"prepare","base":3,"targets":["finger"],"range":["133f","179f"]}').result.tasks
(Invoke-CueRequest '{"op":"prepare","base":4,"targets":["speaker"],"range":["130f","183f"]}').result.tasks
(Invoke-CueRequest (Get-Content examples/gesture/direct.json -Raw)).rev
(Invoke-CueRequest '{"op":"render","rev":6,"kind":"mp4","range":["87f","257f"],"out":"_test/runs/gesture/original.mp4"}').result.path
```

Inspect the actual accent. `writable` includes `tag.at` and `tag.follow.offset`. Both `twist` and `pop` key off `tag.start`, so their keys stay intact.

```powershell
$tag = (Invoke-CueRequest '{"op":"inspect","rev":6,"id":"tag","at":"word:code.start"}').result
$tag.writable
$tag.drivers | ConvertTo-Json -Depth 10
(Invoke-CueRequest (Get-Content examples/gesture/revise.json -Raw)).result.affected
(Invoke-CueRequest '{"op":"render","rev":7,"kind":"mp4","range":["87f","257f"],"out":"_test/runs/gesture/revised.mp4"}').result.path
```

These 12 requests show the clean path. Use each returned revision as the next base if you deviate. For a cold reopen, resend either render with `"cache":"off"` and a new output path. Use `"kind":"wav"` with the same range for the mix.

The actual run used pins 17 and 18 after a discarded draft, retries, a rejected path command and an unsupported hair crossing. Its exact requests, timings, failures and decoded comparisons are under `_test/runs/stage-b-caller/film`. See `notes.md` for the full count.
