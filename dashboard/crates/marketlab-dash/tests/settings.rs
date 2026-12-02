//! Settings and presets.

use marketlab_dash::settings::{Presets, SessionRequest, Settings};
use std::path::PathBuf;

#[test]
fn the_example_settings_are_the_defaults_of_this_machine() {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../dashboard.example.toml");
    let s = Settings::load(Some(&path)).unwrap();
    let d = Settings::default();
    assert_eq!(format!("{s:?}"), format!("{d:?}"));
    let bad = std::env::temp_dir().join(format!("mldash-bad-{}.toml", std::process::id()));
    std::fs::write(&bad, "no_such_key = 1\n").unwrap();
    assert!(Settings::load(Some(&bad)).is_err(), "an unknown key is an error");
    let _ = std::fs::remove_file(&bad);
}

#[test]
fn the_presets_of_this_machine() {
    let p = Presets::detect(&Settings::default());
    let ids: Vec<&str> = p.list.iter().map(|p| p.id.as_str()).collect();
    assert_eq!(&ids[..3], ["sintetico", "referencia-26sep", "ventana-20260921T12Z"]);
    assert_eq!(ids.len(), 9);
    for x in &p.list {
        assert!(x.missing.is_none(), "{} is available here: {:?}", x.id, x.missing);
    }
    // the default is the sample window of 21 September 12Z, seed 103
    let d = p.resolve(&SessionRequest::default(), "s-1").unwrap();
    assert_eq!((d.preset.as_str(), d.spec.seed), ("ventana-20260921T12Z", 103));
    assert!(d
        .spec
        .base_sidecar
        .as_ref()
        .unwrap()
        .to_string_lossy()
        .ends_with("cfg_20260921T12Z.yaml.ext.yaml"));
    assert_eq!(d.t0_abs_ns, Some(1_789_992_000_000_000_000));
    // the reference window, as pinned by version 1.0
    let r = p
        .resolve(
            &SessionRequest {
                preset: Some("referencia-26sep".into()),
                ..Default::default()
            },
            "s-2",
        )
        .unwrap();
    assert_eq!(
        r.reference.as_ref().map(|x| x.name.as_str()),
        Some("c99h1-20260926T00Z-600s-seed101")
    );
    // limits
    let long = SessionRequest {
        preset: Some("sintetico".into()),
        duration_s: Some(3601.0),
        ..Default::default()
    };
    assert!(p.resolve(&long, "s-3").is_err());
    let seats = SessionRequest {
        preset: Some("sintetico".into()),
        seats: Some(5),
        ..Default::default()
    };
    assert!(p.resolve(&seats, "s-4").is_err());
}
