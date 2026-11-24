//! The registry of models (`marketlab_live::model`): the reference model behind it is the model of version 1.0
//! bit for bit, and a second model (the experimental 1.1, `marketlab-v11`) builds through the same registry and
//! reproduces the hashes its own regression pins, with and without probes.

mod common;

use common::*;
use marketlab_live::model::{self, PresetInputs, ReferenceRoots};
use marketlab_live::reference::{self, RealWindowPaths};
use marketlab_live::{params, Overrides, World};

fn roots() -> ReferenceRoots {
    ReferenceRoots {
        repo_root: repo_root(),
        real_window: RealWindowPaths::from_env(),
    }
}

#[test]
fn the_reference_model_is_the_default_of_every_spec() {
    let run = reference::synthetic_2s(&repo_root());
    assert_eq!(run.spec.model, model::DEFAULT_MODEL);
    let m = model::get(run.spec.model).unwrap();
    // its reference runs are those of version 1.0, in the order `verify` runs them
    let names: Vec<&str> = m.references(&roots()).iter().map(|r| r.name).collect();
    assert_eq!(
        names,
        [
            "c99h1-synthetic-2s-seed1",
            "default-5s-seed1",
            "c99h1-20260926T00Z-600s-seed101"
        ]
    );
    // its synthetic preset builds the spec of the reference run
    let p = m.presets().into_iter().find(|p| p.id == "sintetico").unwrap();
    let PresetInputs::Repo {
        config,
        sidecar,
        replay_dir,
    } = p.inputs
    else {
        panic!("the synthetic preset is made of files of the repository");
    };
    let spec = model::repo_spec(m, &repo_root(), config, sidecar, replay_dir, 1, 2 * SECOND);
    assert_eq!(spec, run.spec);
    let world = run_whole(&spec, &hashes_only());
    assert_reference(&world, &run.expected);
}

#[test]
fn a_second_model_reproduces_its_pinned_hashes() {
    let v11 = model::get("v11").unwrap();
    assert!(v11.experimental());
    let runs = v11.references(&roots());
    assert_eq!(runs.len(), 1);
    let run = &runs[0];
    assert_eq!(run.spec.model, "v11");
    // the build registers the agent types of the model: the configuration names `V11HftArb`
    let world = run_whole(&run.spec, &hashes_only());
    assert_reference(&world, &run.expected);
    let meta = world.meta();
    let hft = meta
        .groups
        .iter()
        .find(|g| g.type_name == "V11HftArb")
        .expect("the arbitrageurs");
    assert_eq!(hft.count, 10);
    // probes stay neutral on it
    let world = run_whole(&with_probes(run.spec.clone()), &hashes_only());
    assert_reference(&world, &run.expected);
}

#[test]
fn the_same_configuration_needs_its_model() {
    // without the agent types of 1.1, its configuration does not even parse
    let mut spec = reference::v11_synthetic_90s(&repo_root()).spec;
    spec.model = model::DEFAULT_MODEL;
    spec.duration_ns = SECOND;
    let err = World::build(&spec, &hashes_only()).err().expect("refused");
    assert!(format!("{err:#}").contains("V11HftArb"), "{err:#}");
    spec.model = "nope";
    let err = World::build(&spec, &hashes_only()).err().expect("refused");
    assert!(format!("{err:#}").contains("unknown model"), "{err:#}");
}

#[test]
fn the_catalogue_is_the_models() {
    let v11 = model::get("v11").unwrap();
    let mut spec = reference::v11_synthetic_90s(&repo_root()).spec;
    // the preset values of 1.1 hold no key of the world (its catalogue is the seed and the desk)
    assert!(params::preset_values(&spec).unwrap().is_empty());
    assert!(v11.check("mm.gain_fast", 0.5).is_err());
    // and a key of 1.0 cannot patch it
    spec.overrides = Overrides::identity().with("population.zi", 120.0);
    spec.duration_ns = SECOND;
    assert!(World::build(&spec, &hashes_only()).is_err());
    // the reference model reads its keys from the same kind of files
    let c = model::get(model::DEFAULT_MODEL).unwrap();
    let values = params::preset_values(&reference::synthetic_2s(&repo_root()).spec).unwrap();
    assert!(values.keys().all(|id| c.param(id).is_some()));
    assert!(values.contains_key("population.zi"));
}
