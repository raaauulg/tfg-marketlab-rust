use std::path::PathBuf;

fn run(name: &str) {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../testdata/traces")
        .join(name);
    let s = marketlab_core::replay::replay_file(&p, false).expect("open trace");
    assert!(s.calls > 1000, "{name}: only {} calls replayed", s.calls);
    assert_eq!(s.discrepancies, 0, "{name}: {} calls; first: {:#?}", s.calls, s.details);
}

#[test]
fn default_s1_20s() {
    run("trace-default-s1-20s.jsonl.gz");
}
#[test]
fn k4_s7_10s() {
    run("trace-k4-s7-10s.jsonl.gz");
}
#[test]
fn fuzz_s1() {
    run("trace-fuzz-s1.jsonl.gz");
}
#[test]
fn fuzz_s2() {
    run("trace-fuzz-s2.jsonl.gz");
}
#[test]
fn fuzz_s3() {
    run("trace-fuzz-s3.jsonl.gz");
}
