//! Document schemas: `scene.kdl`, `storyboard.kdl`, components, `parts.kdl`, taste patches and
//! `technique` result specs. Each parser returns the typed document plus located diagnostics;
//! slop is rejected here, at the schema, before any engine code runs (00 invariant 6).

pub mod component;
pub mod expr;
pub mod node;
pub mod parts;
pub mod scene;
pub mod storyboard;
pub mod taste;
pub mod technique;
pub mod values;
