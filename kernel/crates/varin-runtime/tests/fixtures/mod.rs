pub(crate) mod child_dispatch;
pub(crate) mod computer_requests;
pub(crate) mod content_collection;
pub(crate) mod content_window;
pub(crate) mod input_admission;
pub(crate) mod service_composition;

#[allow(dead_code)]
pub(crate) fn subprocess_test_name(module: &str, test: &str) -> String {
    let (_, module) = module.split_once("::").expect("test is inside a domain module");
    format!("{module}::{test}")
}
