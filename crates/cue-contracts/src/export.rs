//! Generation of the committed `contracts/` outputs: JSON Schemas, TypeScript bindings (specta),
//! the code catalog and the MCP tool list. `cargo xtask contracts` writes them;
//! `cargo xtask contracts --check` fails when the committed files drift from the Rust types.

use std::collections::BTreeMap;

use schemars::JsonSchema;
use specta::Types;
use specta_typescript::Typescript;

use crate::codes::Code;

/// The generated file set: path relative to `contracts/` → contents.
pub type Files = BTreeMap<String, String>;

fn schema<T: JsonSchema>() -> Result<String, String> {
    let s = schemars::schema_for!(T);
    serde_json::to_string_pretty(&s)
        .map(|mut t| {
            t.push('\n');
            t
        })
        .map_err(|e| e.to_string())
}

macro_rules! schemas {
    ($files:ident; $( $name:literal => $ty:ty ),* $(,)?) => {
        $( $files.insert(format!("schema/{}.schema.json", $name), schema::<$ty>()?); )*
    };
}

fn json_schemas(files: &mut Files) -> Result<(), String> {
    use crate::{cfg, craft, critic, doc, index, ipc, log, reverse, run, verbs};
    schemas!(files;
        // the craft runner (v1 §2.6)
        "craft.job" => craft::CraftJob,
        "craft.result" => craft::CraftResult,
        "reverse.request" => reverse::ReverseRequest,
        "reverse.call" => reverse::ToolsmithCall,
        "reverse.result" => reverse::ToolsmithResult,
        "reverse.event" => reverse::ReverseEnvelope,
        // documents (KDL schemas, as the typed AST each parser produces)
        "scene" => doc::scene::SceneDoc,
        "storyboard" => doc::storyboard::Storyboard,
        "component" => doc::component::ComponentDoc,
        "parts" => doc::parts::PartSet,
        "taste" => doc::taste::TasteLayer,
        "technique" => doc::technique::TechniqueDoc,
        // TOML schemas
        "style-header" => cfg::style::StyleHeader,
        "provider-manifest" => cfg::provider::ProviderManifest,
        "models-lock" => cfg::models_lock::ModelsLock,
        // verbs
        "verb-call" => verbs::VerbCall,
        "verb-result" => verbs::VerbResult<serde_json::Value>,
        "verb-error" => verbs::VerbError,
        "clone.args" => verbs::CloneArgs,
        "clone.result" => verbs::CloneResult,
        "index.args" => verbs::IndexArgs,
        "index.result" => verbs::IndexResult,
        "look.args" => verbs::LookArgs,
        "look.result" => verbs::LookResult,
        "find.args" => verbs::FindArgs,
        "find.result" => verbs::FindResult,
        "storyboard.args" => verbs::StoryboardArgs,
        "storyboard.result" => verbs::StoryboardResult,
        "place.args" => verbs::PlaceArgs,
        "place.result" => verbs::PlaceResult,
        "tune.args" => verbs::TuneArgs,
        "tune.result" => verbs::TuneResult,
        "canvas.args" => verbs::CanvasArgs,
        "canvas.result" => verbs::CanvasResult,
        "render.args" => verbs::RenderArgs,
        "render.result" => verbs::RenderResult,
        "ask.args" => verbs::AskArgs,
        "ask.result" => verbs::AskResult,
        "history.args" => verbs::HistoryArgs,
        "history.result" => verbs::HistoryResult,
        // run harness
        "run-state" => run::RunState,
        "run-event" => run::RunEvent,
        "gate" => run::Gate,
        "log-event" => log::LogEvent,
        "wire-message" => log::WireMessage,
        "handoff-summary" => log::HandoffSummary,
        // ipc
        "cue-event" => ipc::CueEvent,
        "space-snapshot" => ipc::SpaceSnapshot,
        "settings" => ipc::Settings,
        // index + critic
        "beat-record" => index::BeatRecord,
        "finding" => critic::Finding,
        "compare-answer" => critic::CompareAnswer,
        "shots-answer" => critic::ShotsAnswer,
        "diagnostic" => crate::codes::Diagnostic,
    );
    Ok(())
}

fn ts_types() -> Types {
    use crate::{cfg, codes, craft, critic, doc, index, ipc, log, media, reverse, run, traits, verbs};
    Types::default()
        .register::<craft::CraftJob>()
        .register::<craft::CraftResult>()
        .register::<reverse::ReverseRequest>()
        .register::<reverse::ToolsmithCall>()
        .register::<reverse::ToolsmithResult>()
        .register::<reverse::ReverseEnvelope>()
        .register::<reverse::ReverseReplayArgs>()
        .register::<codes::Code>()
        .register::<codes::CodeKind>()
        .register::<codes::Diagnostic>()
        .register::<doc::scene::SceneDoc>()
        .register::<doc::storyboard::Storyboard>()
        .register::<doc::component::ComponentDoc>()
        .register::<doc::parts::PartSet>()
        .register::<doc::taste::TasteLayer>()
        .register::<doc::technique::TechniqueDoc>()
        .register::<cfg::style::StyleCue>()
        .register::<cfg::provider::ProviderManifest>()
        .register::<cfg::models_lock::ModelsLock>()
        .register::<verbs::Verb>()
        .register::<verbs::VerbCall>()
        .register::<verbs::VerbResult<specta_typescript::Unknown>>()
        .register::<verbs::CloneResult>()
        .register::<verbs::IndexResult>()
        .register::<verbs::LookResult>()
        .register::<verbs::FindResult>()
        .register::<verbs::StoryboardResult>()
        .register::<verbs::PlaceResult>()
        .register::<verbs::TuneResult>()
        .register::<verbs::CanvasResult>()
        .register::<verbs::RenderResult>()
        .register::<verbs::AskResult>()
        .register::<verbs::HistoryResult>()
        .register::<verbs::ToolDef>()
        .register::<run::RunState>()
        .register::<run::RunEvent>()
        .register::<run::Effect>()
        .register::<run::Gate>()
        .register::<log::LogEvent>()
        .register::<log::WireMessage>()
        .register::<log::HandoffSummary>()
        .register::<log::ProjectionPolicy>()
        .register::<index::BeatRecord>()
        .register::<index::BeatsHeader>()
        .register::<index::IndexProgress>()
        .register::<critic::Finding>()
        .register::<critic::CriticReport>()
        .register::<critic::CompareAnswer>()
        .register::<critic::ShotsAnswer>()
        .register::<media::HwCaps>()
        .register::<media::MediaInfo>()
        .register::<media::EncodeSettings>()
        .register::<media::BusEvent>()
        .register::<traits::EncodeReport>()
        .register::<traits::GpuBudget>()
        .register::<traits::ResourceRecord>()
        .register::<ipc::CueEvent>()
        .register::<ipc::SpaceSnapshot>()
        .register::<ipc::Unit>()
        .register::<ipc::FirstRunStatus>()
        .register::<ipc::SessionSummary>()
        .register::<ipc::SessionCreateArgs>()
        .register::<ipc::MessageSendArgs>()
        .register::<ipc::MessageSendResult>()
        .register::<ipc::SpaceArgs>()
        .register::<ipc::GateResolveArgs>()
        .register::<ipc::SubscribeArgs>()
        .register::<ipc::SubscribeAck>()
        .register::<ipc::PreviewSubscribeArgs>()
        .register::<ipc::PreviewAck>()
        .register::<ipc::PreviewControlArgs>()
        .register::<ipc::StillArgs>()
        .register::<ipc::StillRef>()
        .register::<ipc::SpaceSummary>()
        .register::<ipc::SpaceListArgs>()
        .register::<ipc::SpaceCreateArgs>()
        .register::<ipc::TemplateSummary>()
        .register::<ipc::TemplateArgs>()
        .register::<ipc::TemplateDetail>()
        .register::<ipc::ResourcesSearchArgs>()
        .register::<ipc::EffectSummary>()
        .register::<ipc::HitTestArgs>()
        .register::<ipc::HitTestResult>()
        .register::<ipc::EditArgs>()
        .register::<ipc::PendingChange>()
        .register::<ipc::CommitArgs>()
        .register::<ipc::ReattachArgs>()
        .register::<ipc::PatchArgs>()
        .register::<ipc::ExportArgs>()
        .register::<ipc::ExportRef>()
        .register::<ipc::ProviderStatus>()
        .register::<ipc::AuthArgs>()
        .register::<ipc::Settings>()
        .register::<ipc::FeedExport>()
        .register::<crate::ids::GateId>()
        .register::<crate::ids::CommitId>()
}

fn ts_bindings() -> Result<String, String> {
    let types = ts_types();
    let header = "// GENERATED by `cargo xtask contracts` from crates/cue-contracts. Do not edit.\n\
                  // Frozen contract: change the Rust types through an amendment (contracts/CHANGELOG.md).\n";
    let mut out =
        Typescript::default().header(header).export(&types, specta_serde::Format).map_err(|e| e.to_string())?;
    // the Tauri command surface
    out.push_str("\n/** Every Tauri command (frozen in P1). Args/results are the types above. */\n");
    out.push_str("export interface CueCommands {\n");
    for c in crate::ipc::COMMANDS {
        out.push_str(&format!("\t/** {} */\n\t{}(args: {}): Promise<{}>;\n", c.doc, c.name, c.args, c.result));
    }
    out.push_str("}\n\n");
    out.push_str("export const COMMAND_NAMES = [\n");
    for c in crate::ipc::COMMANDS {
        out.push_str(&format!("\t\"{}\",\n", c.name));
    }
    out.push_str("] as const satisfies readonly (keyof CueCommands)[];\n\n");
    // the code catalog with hints
    out.push_str("/** Default fix hints for every code. */\nexport const CODE_HINTS: Record<Code, string> = {\n");
    for c in Code::ALL {
        out.push_str(&format!("\t{:?}: {:?},\n", c.as_str(), c.hint()));
    }
    out.push_str("};\n\n/** Seq values the view has seen; drop `seq <= lastSeen`, re-subscribe on a gap. */\n");
    out.push_str(&format!("export const SNAPSHOT_GAP = {};\n", crate::ipc::SNAPSHOT_GAP));
    Ok(out)
}

fn catalog() -> Result<String, String> {
    let v: Vec<serde_json::Value> = Code::ALL
        .iter()
        .map(|c| serde_json::json!({ "code": c.as_str(), "kind": c.kind(), "hint": c.hint() }))
        .collect();
    serde_json::to_string_pretty(&v)
        .map(|mut s| {
            s.push('\n');
            s
        })
        .map_err(|e| e.to_string())
}

fn tools() -> Result<String, String> {
    serde_json::to_string_pretty(&crate::verbs::tool_defs())
        .map(|mut s| {
            s.push('\n');
            s
        })
        .map_err(|e| e.to_string())
}

/// Generate every committed output.
pub fn generate() -> Result<Files, String> {
    let mut files = Files::new();
    json_schemas(&mut files)?;
    files.insert("ts/cue-contracts.ts".into(), ts_bindings()?);
    files.insert("catalog/codes.json".into(), catalog()?);
    files.insert("catalog/tools.json".into(), tools()?);
    files.insert("VERSION".into(), format!("{}\n", crate::CONTRACTS_VERSION));
    Ok(files)
}
