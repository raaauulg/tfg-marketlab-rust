//! The static site (`marketlab-dash export-static`, protocol §7): the compiled front end, the chosen
//! recordings of the library, `recordings/index.json` with the rows `GET /api/recordings` gives for them, and
//! `static.json`, by which the front end knows it runs without a server. The result opens with any file
//! server. Nothing is published: the command only writes into its output directory.

use crate::engine::SERVER;
use crate::library::{self, state, Library};
use crate::settings::Presets;
use crate::wire;
use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

/// Directory of the recordings inside the site.
pub const RECORDINGS_DIR: &str = "recordings";
/// The rows of the recordings of the site.
pub const INDEX_FILE: &str = "recordings/index.json";
/// What tells the front end that it is a static site.
pub const STATIC_FILE: &str = "static.json";

/// Which recordings of the library go into the site.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Selection {
    /// None: the front end and the results only.
    None,
    /// Every readable recording of the library (an unreadable one is left out and reported).
    All,
    /// These, by name; any of them missing or unreadable stops the export.
    Names(Vec<String>),
}

/// Copies the files of `from` into `to`, recursively (links are followed). Returns the files and bytes copied.
fn copy_tree(from: &Path, to: &Path) -> Result<(u64, u64)> {
    std::fs::create_dir_all(to).with_context(|| format!("creating {}", to.display()))?;
    let (mut files, mut bytes) = (0, 0);
    let mut entries: Vec<_> = std::fs::read_dir(from)
        .with_context(|| format!("reading {}", from.display()))?
        .collect::<std::io::Result<_>>()?;
    entries.sort_by_key(std::fs::DirEntry::file_name);
    for e in entries {
        let src = e.path();
        let dst = to.join(e.file_name());
        let meta = std::fs::metadata(&src).with_context(|| format!("reading {}", src.display()))?;
        if meta.is_dir() {
            let (f, b) = copy_tree(&src, &dst)?;
            files += f;
            bytes += b;
        } else if meta.is_file() {
            bytes += std::fs::copy(&src, &dst).with_context(|| format!("copying {}", src.display()))?;
            files += 1;
        }
    }
    Ok((files, bytes))
}

/// Writes the static site into `out`, which must not exist or be empty: the front end of `web` (a compiled
/// `web/dist`, with its `index.html`), the recordings chosen and their index. Returns a summary.
///
/// # Errors
/// Fails if `web` is not a compiled front end, `out` is not empty or lies inside `web`, a recording named is
/// missing or unreadable, or a file cannot be written.
pub fn export_static(
    lib: &Library,
    presets: Option<&Presets>,
    web: &Path,
    out: &Path,
    selection: &Selection,
) -> Result<Value> {
    ensure!(
        web.join("index.html").is_file(),
        "{} is not a compiled front end (no index.html): build it first (npm run build in web/)",
        web.display()
    );
    if out.exists() {
        ensure!(out.is_dir(), "{} exists and is not a directory", out.display());
        ensure!(
            std::fs::read_dir(out)?.next().is_none(),
            "{} is not empty: the export writes into a new or empty directory",
            out.display()
        );
    }
    std::fs::create_dir_all(out).with_context(|| format!("creating {}", out.display()))?;
    let (web_c, out_c) = (web.canonicalize()?, out.canonicalize()?);
    ensure!(
        !out_c.starts_with(&web_c),
        "the output directory lies inside the front end it copies"
    );
    for taken in [RECORDINGS_DIR, STATIC_FILE] {
        ensure!(
            !web.join(taken).exists(),
            "the front end already has {taken}: it is the export's"
        );
    }
    // every recording is checked before anything is written
    let names: Vec<String> = match selection {
        Selection::None => Vec::new(),
        Selection::All => crate::recording::list_library(lib.dir())
            .into_iter()
            .map(|(n, _)| n)
            .collect(),
        Selection::Names(raw) => raw
            .iter()
            .map(|n| library::name_of(n.trim()).map_err(anyhow::Error::new))
            .collect::<Result<_>>()?,
    };
    let mut rows = Vec::new();
    let mut skipped = Vec::new();
    for name in &names {
        let prefix = format!("{RECORDINGS_DIR}/");
        let Some(mut row) = lib.row(name, presets, &prefix) else {
            bail!("no recording {name} in {}", lib.dir().display());
        };
        if let Some(e) = row.get("error").and_then(Value::as_str) {
            if *selection == Selection::All {
                skipped.push(json!({"name": name, "error": e}));
                continue;
            }
            bail!("{name} cannot be read: {e}");
        }
        // nothing runs in a static site
        if row["verification"]["state"] == state::RUNNING {
            row["verification"] = json!({"state": state::UNVERIFIED});
        }
        rows.push(row);
    }
    let (files, web_bytes) = copy_tree(web, out)?;
    let dir = out.join(RECORDINGS_DIR);
    std::fs::create_dir_all(&dir)?;
    let mut rec_bytes = 0;
    for row in &rows {
        let name = row["name"].as_str().unwrap_or_default();
        rec_bytes += std::fs::copy(lib.path(name), dir.join(name)).with_context(|| format!("copying {name}"))?;
    }
    let mut index = serde_json::to_vec_pretty(&Value::Array(rows.clone()))?;
    index.push(b'\n');
    std::fs::write(out.join(INDEX_FILE), index)?;
    let exported_s = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    let marker = json!({
        "static": true, "proto": wire::PROTO, "server": SERVER, "exported_s": exported_s,
        "recordings": INDEX_FILE, "count": rows.len(),
    });
    let mut text = serde_json::to_vec_pretty(&marker)?;
    text.push(b'\n');
    std::fs::write(out.join(STATIC_FILE), text)?;
    Ok(json!({
        "out": out.display().to_string(), "web": web.display().to_string(),
        "web_files": files, "web_bytes": web_bytes,
        "recordings": rows.iter().map(|r| r["name"].clone()).collect::<Vec<_>>(),
        "recording_bytes": rec_bytes, "skipped": skipped,
    }))
}

/// The front end of a workspace (`dashboard/web/dist` under the repository root).
pub fn default_web(repo_root: &Path) -> PathBuf {
    repo_root.join("dashboard/web/dist")
}
