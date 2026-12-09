//! Trusted standalone text admission. Generation remains the original inference executor.
use super::*;
use varin_runtime::catalog::model_text::{ModelTextAdmit, ModelTextReadParams};
pub(super) fn execute(
    runtime: Arc<RunSupervisor>,
    method: &str,
    params: Value,
    cancelled: &AtomicBool,
) -> Result<Value, KernelError> {
    let owner = runtime.catalog();
    let lock = || {
        owner
            .lock()
            .map_err(|_| KernelError::Storage("Catalog owner failed".into()))
    };
    match method {
        "runtime.model_text.admit" => {
            let p: ModelTextAdmit = serde_json::from_value(params)?;
            let prep = lock()?.prepare_inference_content();
            let body = prep
                .write(&serde_json::to_value(&p.generation)?)
                .map_err(domain)?;
            if cancelled.load(Ordering::Acquire) {
                return Err(KernelError::Cancelled);
            }
            let id = lock()?.admit_model_text(&p, body).map_err(domain)?;
            Ok(json!({"requestId":id}))
        }
        "runtime.model_text.cancel" => {
            let p: ModelTextReadParams = serde_json::from_value(params)?;
            lock()?.cancel_model_text(&p.request_id).map_err(domain)?;
            runtime.cancel_operation_control(&p.request_id);
            Ok(serde_json::to_value(
                lock()?.model_text_status(&p.request_id).map_err(domain)?,
            )?)
        }
        _ => Err(KernelError::Protocol(
            "Unknown standalone text method".into(),
        )),
    }
}
